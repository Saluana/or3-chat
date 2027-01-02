import { createError } from 'h3';
import { useRuntimeConfig } from '#imports';
import { fetchWithResponseDeadline, readResponseJsonWithIdleDeadline } from '~~/shared/openrouter/deadlines';
import type { SessionContext } from '~/core/hooks/hook-types';
import { checkRateLimit } from '../utils/rate-limit';
import { openRouterCredentialOperation } from './openrouter';

export async function admitOpenRouterOAuth(userId: string) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Partial runtime configs can omit secrets.
    if (!useRuntimeConfig().secrets?.provider) throw createError({ statusCode: 503, statusMessage: 'OpenRouter credential storage unavailable.' });
    if (!await checkRateLimit(`openrouter-oauth:${userId}`, { max: 10, window: 60 })) throw createError({ statusCode: 429 });
}

/** Both transports validate their own transaction first. Only vault metadata leaves the host. */
export async function exchangeAndSaveOpenRouter(
    session: SessionContext, code: string, verifier: string, stage?: (name: string) => void
) {
    let key: string;
    try {
        stage?.('code-exchange');
        const response = await fetchWithResponseDeadline('https://openrouter.ai/api/v1/auth/keys', {
            method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
        }, { timeoutMs: 15_000 });
        if (!response.ok) {
            stage?.(`code-exchange-http-${response.status}`);
            void response.body?.cancel().catch(() => {});
            throw new Error('Exchange refused');
        }
        stage?.('exchange-response');
        const payload = await readResponseJsonWithIdleDeadline<unknown>(response, { maxBytes: 2048, totalTimeoutMs: 15_000 });
        if (!payload || typeof payload !== 'object' || !('key' in payload) || typeof payload.key !== 'string') throw new Error('Invalid response');
        key = payload.key;
    } catch {
        // Even a JSON parse error can contain a fragment of the credential.
        throw createError({ statusCode: 502, statusMessage: 'OpenRouter authorization failed.' });
    }
    stage?.('credential-storage');
    return openRouterCredentialOperation(session, { operation: 'save', key });
}
