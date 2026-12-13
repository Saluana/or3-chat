/**
 * @module server/api/workspaces/[id].patch
 *
 * Purpose:
 * Updates workspace metadata.
 */
import { z } from 'zod';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { defineEventHandler, createError, getRouterParam } from 'h3';
import {
    requireWorkspaceSession,
    resolveTargetWorkspaceSession,
    resolveWorkspaceStore,
} from './_helpers';
import { requireCan } from '../../auth/can';
import { invalidateSharedSessionCacheForIdentity } from '../../auth/session';
import { useRuntimeConfig } from '#imports';

const BodySchema = z.object({
    name: z.string(),
    description: z.string().nullish(),
}).strict();

export default defineEventHandler(async (event) => {
    requireCloudMutation(event);
    const session = await requireWorkspaceSession(event);
    const store = resolveWorkspaceStore(event);

    const workspaceId = getRouterParam(event, 'id');
    if (!workspaceId) {
        throw createError({ statusCode: 400, statusMessage: 'Workspace id is required' });
    }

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

    const targetSession = await resolveTargetWorkspaceSession(
        session,
        store,
        workspaceId
    );
    requireCan(targetSession, 'workspace.write', {
        kind: 'workspace',
        id: workspaceId,
    });

    await store.updateWorkspace({
        userId: session.user.id,
        workspaceId,
        name,
        description: description || null,
    });

    // Session context carries the workspace name; a renamed restore must not
    // keep showing its "incomplete" name until the cache expires.
    invalidateSharedSessionCacheForIdentity({
        provider: session.provider,
        providerUserId: session.providerUserId,
        storeId:
            (useRuntimeConfig(event).sync as { provider?: string } | undefined)?.provider ||
            (useRuntimeConfig(event).public as { sync?: { provider?: string } }).sync?.provider ||
            'convex',
    });

    return { ok: true };
});
