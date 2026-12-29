import { createError, defineEventHandler, getHeader, setResponseHeader, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { consumeFairSyncRequest } from '../../utils/sync/fair-rate-limits';
import type { ZodType } from 'zod';
import { requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import { isSsrAuthEnabled } from '../../utils/auth/is-ssr-auth-enabled';
import { setNoCacheHeaders } from '../../utils/headers';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireStorageWorkspaceAccess } from '../../utils/storage/workspace-access';
import { requireHistoryCapability } from '../../utils/sync/history-incarnation';
import { isSyncEnabled } from '../../utils/sync/is-sync-enabled';
import { checkSyncRateLimit, getSyncRateLimitStats } from '../../utils/sync/rate-limiter';
import { observeSyncRequest } from '../observations';

type Operation = 'push' | 'pull' | 'snapshot' | 'cursor';

/** Common admission boundary for workspace data transfer. The adapter-specific
 * handler records the request at the point its own admission checks complete.
 *
 * Membership can be revoked while a request waits. Reads are rechecked here
 * before delivery; mutations must await `authorize` immediately before their write. */
export function defineSyncDataHandler<T extends { scope: { workspaceId: string } }, R>(
    operation: Operation,
    schema: ZodType<T>,
    maxBytes: number,
    handle: (event: H3Event, request: T, userId: string, authorize: () => Promise<void>) => Promise<R>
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
        const runtime = operation === 'pull' || operation === 'cursor' ? useRuntimeConfig(event) : null;
        const publicConfig = runtime?.public as { syncFairLimits?: boolean } | undefined;
        const optedIn = publicConfig?.syncFairLimits === true;
        const limits = runtime?.limits as { operationRateLimits?: Record<string, unknown> } | undefined;
        const fair = optedIn && !limits?.operationRateLimits?.[`sync:${operation}`];
        const expectedUser = getHeader(event, 'x-or3-account-id');
        if (expectedUser !== undefined && expectedUser !== userId) {
            throw createError({ statusCode: 401, statusMessage: 'Workspace session changed' });
        }
        const workspaceId = request.data.scope.workspaceId;
        const permission = operation === 'push' ? 'workspace.write' : 'workspace.read';
        requireCan(session, permission, { kind: 'workspace', id: workspaceId });
        const authorize = () => requireStorageWorkspaceAccess(event, session, workspaceId, permission);
        const run = async () => {
            const result = await handle(event, request.data, userId, authorize);
            if (operation === 'pull' || operation === 'snapshot') await authorize();
            return result;
        };

        return observeSyncRequest(event, userId, workspaceId, operation, () => {
            if (fair && (operation === 'pull' || operation === 'cursor')) {
                const result = consumeFairSyncRequest(userId, operation, getHeader(event, 'x-or3-sync-installation'));
                setResponseHeader(event, 'X-RateLimit-Limit', String(result.limit));
                setResponseHeader(event, 'X-RateLimit-Remaining', String(result.remaining));
                enforceRateLimit(event, result);
                return run();
            }
            const rateKey = `sync:${operation}`;
            enforceRateLimit(event, checkSyncRateLimit(userId, rateKey));
            const stats = getSyncRateLimitStats(userId, rateKey);
            if (stats) {
                setResponseHeader(event, 'X-RateLimit-Limit', String(stats.limit));
                setResponseHeader(event, 'X-RateLimit-Remaining', String(stats.remaining));
            }
            return run();
        });
    });
}
