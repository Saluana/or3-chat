import { getOpenRouterDecisionsUrl } from './url';
import { decisionsResponseFromJSON } from '@openrouter/sdk/models/decisionsresponse.js';
import { DEFAULT_HEADERS } from './request-options';
import type { DecisionsRequest } from '@openrouter/sdk/models';

/** Optional OpenRouter Decisions operation; callers retain their own policy and deadline. */
export function createOpenRouterDecisions(options: {
    apiKey: string;
    origin: string;
    signal: AbortSignal;
    beforeDispatch?: () => Promise<void>;
}) {
    return async (request: DecisionsRequest, timeoutMs: number) => {
        const signal = AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]);
        await options.beforeDispatch?.();
        signal.throwIfAborted();
        const response = await fetch(getOpenRouterDecisionsUrl(options.origin), {
            method: 'POST', redirect: 'error', signal,
            headers: { ...DEFAULT_HEADERS, Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
        });
        if (!response.ok) throw Object.assign(new Error('OpenRouter Decisions unavailable.'), { status: response.status });
        const result = decisionsResponseFromJSON(await response.text());
        if (!result.ok) throw new Error('Invalid OpenRouter Decisions response.');
        return result.value;
    };
}
