import { createError, defineEventHandler, readBody } from 'h3';
import { requireAdminApiContext } from './api';
import { getAdminUserStore } from './stores/registry';
import { invalidateSharedSessionCacheForIdentity } from '../auth/session';
import { requireAdminEnabled } from '../utils/admin/is-admin-enabled';
import { enforceGenericAdminRateLimit } from './auth/rate-limit';

export function defineAdminUserMutation(
    method: 'grantAdmin' | 'revokeAdmin',
    policy: { mutation: true; superAdminOnly: true }
) {
    return defineEventHandler(async (event) => {
        requireAdminEnabled(event);
        enforceGenericAdminRateLimit(event);
        await requireAdminApiContext(event, policy);

        const body = await readBody<Record<string, unknown> | null>(event);
        const userId = body && typeof body === 'object' && typeof body.userId === 'string'
            ? body.userId.trim() : '';
        if (!userId) throw createError({ statusCode: 400, statusMessage: 'Valid user ID is required' });

        await getAdminUserStore(event)[method]({ userId });
        const config = useRuntimeConfig(event);
        invalidateSharedSessionCacheForIdentity({ storeId: config.sync.provider || config.public.sync.provider || 'convex' });
        return { success: true };
    });
}
