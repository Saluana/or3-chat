import { createError, defineEventHandler, getRequestIP } from 'h3';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';
import { requireWorkspaceSession } from '../../workspaces/_helpers';
import { getConnectServerConfig } from '../../../connect/config';
import { requireConnectStore } from '../../../connect/store/require';
import { createConnectUserCodeLookup } from '../../../connect/crypto';
import {
    noStore,
    normalizeUserCode,
} from '../../../connect/helpers';
import { getRateLimitProvider } from '../../../utils/rate-limit/store';
import { requireSameOriginMutation } from '../../../utils/security/mutation-guard';

export default defineEventHandler(async (event) => {
    noStore(event);
    requireSameOriginMutation(event, {
        intentHeader: 'x-or3-connect-intent',
        intentValue: 'deny',
        requireJson: true,
    });
    const config = getConnectServerConfig(event);
    const session = await requireWorkspaceSession(event);
    const denialLimit = await getRateLimitProvider().checkAndRecord(
        `connect:deny:${session.user?.id ?? 'anonymous'}:${getRequestIP(event) || 'unknown'}`,
        { windowMs: 60_000, maxRequests: 10 }
    );
    if (!denialLimit.allowed) {
        throw createError({
            statusCode: 429,
            statusMessage: 'Too many connection attempts. Try again shortly.',
        });
    }
    const body = await readLimitedJsonBody<{ code?: unknown } | null | undefined>(event);
    const code = normalizeUserCode(body?.code);
    const store = requireConnectStore();
    const authorization = await store.getAuthorizationByUserHash(
        createConnectUserCodeLookup(code, config.encryptionKey),
        Date.now()
    );
    if (!authorization) {
        throw createError({
            statusCode: 404,
            statusMessage: 'This connection request is no longer available.',
        });
    }
    await store.denyAuthorization(authorization._id, Date.now());
    return { denied: true };
});
