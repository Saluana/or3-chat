/**
 * POST {code, verifier} → {ticket?}. The Mac app's window trades the one-time code for a session of its own.
 *
 * Nobody is signed in here yet, so there is no `can()`: the code and the app's secret together are the
 * proof. They only ever reach this window from the app itself, never from a link or another page.
 */
import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { z } from 'zod';
import { useRuntimeConfig } from '#imports';
import { appSignInCodes, isAppSecret } from '../../../shared/auth/server/app-sign-in';
import { getAuthProvider } from '../../auth/registry';
import { assertAccountOpen } from '../../utils/account-deletion/registry';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { getClientIp, normalizeProxyTrustConfig } from '../../utils/net/request-identity';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { getRateLimitProvider } from '../../utils/rate-limit/store';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { mutationOrigin, requireSameOriginMutation } from '../../utils/security/mutation-guard';

const secret = z.string().refine(isAppSecret);
const Body = z.object({ code: secret, verifier: secret }).strict();
/** The same answer for every reason, so trying teaches nothing. */
const refused = () => createError({ statusCode: 401, statusMessage: 'This sign-in has ended. Start again.' });

export default defineEventHandler(async (event) => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!isSsrAuthEnabled(event)) throw createError({ statusCode: 404, statusMessage: 'Not Found' });
    requireSameOriginMutation(event, { intentHeader: 'x-or3-desktop-intent', intentValue: 'sign-in', requireJson: true });
    const address = getClientIp(event, normalizeProxyTrustConfig(useRuntimeConfig(event).security.proxy)) ??
        event.node.req.socket.remoteAddress ?? 'unknown';
    enforceRateLimit(event, await getRateLimitProvider().checkAndRecord(`desktop:session:${address}`, { windowMs: 60_000, maxRequests: 20 }),
        'Too many tries. Wait a minute and try again.');
    const parsed = Body.safeParse(await readLimitedJsonBody(event, 256));
    const person = parsed.success ? appSignInCodes.redeem(parsed.data.code, parsed.data.verifier, Date.now()) : null;
    if (!person || person.origin !== mutationOrigin(event)) throw refused();
    assertAccountOpen(person.provider, person.providerUserId, person.userId);
    const provider = getAuthProvider(person.provider);
    // A password changed since the person agreed ends this along with every other session.
    if (!provider?.startAppSession || await provider.appSessionVersion?.(person.providerUserId) !== person.version) throw refused();
    const started = await provider.startAppSession(event, person.providerUserId);
    if (!started) throw refused();
    return started.ticket ? { ticket: started.ticket } : {};
});
