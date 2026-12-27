/** POST {challenge} → {code}. A signed-in person pressed "Open OR3 on this Mac". */
import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { z } from 'zod';
import { appSignInCodes, isAppSecret } from '../../../shared/auth/server/app-sign-in';
import { getAuthProvider } from '../../auth/registry';
import { resolveSessionContext } from '../../auth/session';
import { assertUserOpen } from '../../utils/account-deletion/registry';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { getRateLimitProvider } from '../../utils/rate-limit/store';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { mutationOrigin, requireSameOriginMutation } from '../../utils/security/mutation-guard';

const Body = z.object({ challenge: z.string().refine(isAppSecret) }).strict();

export default defineEventHandler(async (event) => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    requireSameOriginMutation(event, { intentHeader: 'x-or3-desktop-intent', intentValue: 'sign-in', requireJson: true });
    const session = await resolveSessionContext(event);
    const userId = session.user?.id;
    if (!session.authenticated || !userId || !session.provider || !session.providerUserId)
        throw createError({ statusCode: 401, statusMessage: 'Sign in to continue.' });
    enforceRateLimit(event, await getRateLimitProvider().checkAndRecord(`desktop:grant:${userId}`, { windowMs: 60_000, maxRequests: 10 }),
        'Too many tries. Wait a minute and try again.');
    assertUserOpen(userId);
    const provider = getAuthProvider(session.provider);
    if (!provider?.startAppSession)
        throw createError({ statusCode: 409, statusMessage: 'This server can’t sign in the Mac app this way.' });
    const parsed = Body.safeParse(await readLimitedJsonBody(event, 256));
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Start again from the Mac app.' });
    const version = await provider.appSessionVersion?.(session.providerUserId);
    const code = appSignInCodes.issue(
        { provider: session.provider, providerUserId: session.providerUserId, userId, origin: mutationOrigin(event), version },
        parsed.data.challenge, Date.now());
    if (!code) throw createError({ statusCode: 503, statusMessage: 'Signing in is busy. Try again shortly.' });
    return { code };
});
