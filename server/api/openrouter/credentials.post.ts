import { createError, defineEventHandler, getHeader, setResponseHeader } from 'h3';
import { resolveSessionContext } from '../../auth/session';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { checkRateLimit } from '../../utils/rate-limit';
import { admitOpenRouterOAuth, exchangeAndSaveOpenRouter } from '../../secrets/openrouter-oauth';
import { openRouterCredentialOperation, requireAccount } from '../../secrets/openrouter';

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!isSsrAuthEnabled(event)) throw createError({ statusCode: 404 });
    requireCloudMutation(event);
    const session = await resolveSessionContext(event);
    if (!session.authenticated || !session.user?.id) throw createError({ statusCode: 401 });
    // Cookies may switch accounts before the tab's reactive session state.
    if (getHeader(event, 'x-or3-account') !== JSON.stringify([session.provider, session.user.id]))
        throw createError({ statusCode: 409, statusMessage: 'The signed-in account changed. Refresh before trying again.' });
    if (!await checkRateLimit(`openrouter-credentials:${session.user.id}`, { max: 30, window: 60 })) {
        setResponseHeader(event, 'Retry-After', 60); throw createError({ statusCode: 429 });
    }
    // The paired browser owns the PKCE transaction. Only the verified Mac channel
    // can submit its result here, never a normal Cloud browser or localhost tab.
    const remote = event.context.remoteWorkspace === true;
    const body = await readLimitedJsonBody<Record<string, unknown> | null>(event, remote ? 4096 : 2048);
    if (body?.operation === 'exchange') {
        if (!remote || Object.keys(body).some(key => !['operation', 'code', 'verifier'].includes(key))
            || typeof body.code !== 'string' || !body.code.trim() || body.code.length > 2048
            || typeof body.verifier !== 'string' || !/^[a-f0-9]{128}$/.test(body.verifier))
            throw createError({ statusCode: 400, statusMessage: 'Invalid OpenRouter connection request.' });
        requireAccount(session);
        await admitOpenRouterOAuth(session.user.id);
        return exchangeAndSaveOpenRouter(session, body.code, body.verifier);
    }
    return openRouterCredentialOperation(session, body);
});
