/**
 * @module server/api/workspaces/index.post
 *
 * Purpose:
 * Creates a new workspace for the current user.
 */
import { z } from 'zod';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { enforceRateLimit } from '../../utils/rate-limit/enforce';
import { checkAndRecordSyncRateLimit } from '../../utils/sync/rate-limiter';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { defineEventHandler, createError } from 'h3';
import { requireWorkspaceSession, resolveWorkspaceStore } from './_helpers';
import { provisionWorkspaceDefaults } from '../../workspaces/provisioning';

const BodySchema = z.object({
    name: z.string(),
    description: z.string().nullish(),
    restore: z.literal(true).optional(),
}).strict();

function provisioningWarnings(result?: { warnings?: string[] }) {
    return result?.warnings ?? [];
}

export default defineEventHandler(async (event) => {
    requireCloudMutation(event);
    const session = await requireWorkspaceSession(event);
    const store = resolveWorkspaceStore(event);

    const parsed = BodySchema.safeParse(await readLimitedJsonBody(event));
    if (!parsed.success) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid workspace request' });
    }
    const body = parsed.data;
    const name = body.name.trim();
    const description = body.description?.trim() ?? null;

    if (!name) {
        throw createError({ statusCode: 400, statusMessage: 'Workspace name is required' });
    }
    if (name.length > 100) {
        throw createError({
            statusCode: 400,
            statusMessage: 'Workspace name must be under 100 characters',
        });
    }
    if (description && description.length > 1000) {
        throw createError({
            statusCode: 400,
            statusMessage: 'Description must be under 1000 characters',
        });
    }

    if (!session.user?.id) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }

    enforceRateLimit(event, checkAndRecordSyncRateLimit(session.user.id, 'workspace:create'));
    const result = await store.createWorkspace({
        userId: session.user.id,
        name,
        description: description || null,
    });

    let warnings: string[] = [];
    try {
        const resultDefaults = await provisionWorkspaceDefaults(event, result.workspaceId, {
            ownerUserId: session.user.id, name, ...(body.restore ? { restore: true } : {}),
        });
        warnings = provisioningWarnings(resultDefaults);
    }
    catch { warnings = [`Plugin defaults could not be applied to workspace ${result.workspaceId}; review its plugin settings.`]; }

    return { id: result.workspaceId, ...(warnings.length ? { provisioningWarning: warnings.join(' ') } : {}) };
});
