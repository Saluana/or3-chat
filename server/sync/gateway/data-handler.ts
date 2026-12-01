import { createError, defineEventHandler, getHeader, setResponseHeader, type H3Event } from 'h3';
import type { ZodType } from 'zod';
import { requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { setNoCacheHeaders } from '../../utils/headers';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireHistoryCapability } from '../../utils/sync/history-incarnation';
import { isSyncEnabled } from '../../utils/sync/is-sync-enabled';
import { checkSyncRateLimit, getSyncRateLimitStats } from '../../utils/sync/rate-limiter';
import { observeSyncRequest } from '../observations';

type Operation = 'push' | 'pull' | 'snapshot' | 'cursor';

/** Common admission boundary for workspace data transfer. The adapter-specific
 * handler records the request at the point its own admission checks complete. */
export function defineSyncDataHandler<T extends { scope: { workspaceId: string } }, R>(
    operation: Operation,
    schema: ZodType<T>,
    maxBytes: number,
    handle: (event: H3Event, request: T, userId: string) => Promise<R>
) {
    return defineEventHandler(async (event) => {
        if (!isSsrAuthEnabled(event) || !isSyncEnabled(event)) {
            throw createError({ statusCode: 404, statusMessage: 'Not Found' });
        }
        if (operation !== 'cursor') setNoCacheHeaders(event);
        if (operation === 'cursor' || operation === 'push') requireCloudMutation(event);

        const body = await readLimitedJsonBody(event, maxBytes, { allowGzip: operation === 'push' });
        requireHistoryCapability(body);
        const request = schema.safeParse(body);
        if (!request.success) {
            throw createError({ statusCode: 400, statusMessage: `Invalid ${operation} request` });
        }

        const session = await resolveSessionContext(event);
        if (!session.authenticated || !session.user || !session.workspace) {
            throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
        }
        const userId = session.user.id;
        if (operation === 'push') {
            const expectedUser = getHeader(event, 'x-or3-account-id');
            if (expectedUser !== undefined && expectedUser !== userId) {
                throw createError({ statusCode: 401, statusMessage: 'Workspace session changed' });
            }
        }
        const workspaceId = request.data.scope.workspaceId;
        requireCan(session, operation === 'push' ? 'workspace.write' : 'workspace.read', {
            kind: 'workspace', id: workspaceId,
        });

        return observeSyncRequest(event, userId, workspaceId, operation, () => {
            const rateKey = `sync:${operation}`;
            enforceRateLimit(event, checkSyncRateLimit(userId, rateKey));
            const stats = getSyncRateLimitStats(userId, rateKey);
            if (stats) {
                setResponseHeader(event, 'X-RateLimit-Limit', String(stats.limit));
                setResponseHeader(event, 'X-RateLimit-Remaining', String(stats.remaining));
            }
            return handle(event, request.data, userId);
        });
    });
}
