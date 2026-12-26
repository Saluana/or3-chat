/**
 * @module server/api/workspaces/active.post
 *
 * Purpose:
 * Sets the active workspace for the current user.
 */
import { z } from 'zod';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
import { defineEventHandler, createError } from 'h3';
import {
    requireWorkspaceSession,
    resolveTargetWorkspaceSession,
    resolveWorkspaceStore,
} from './_helpers';
import { requireCan } from '../../auth/can';
import { invalidateSharedSessionCacheForIdentity } from '../../auth/session';
import { revokeHostActivationsForUserWorkspace } from '../../utils/plugins/isolation/activation-registry';
import { useRuntimeConfig } from '#imports';
import { templateHostEnabled } from '../../workspace-templates/store';

const BodySchema = z.object({
    id: z.string().trim().min(1).max(1024),
}).strict();

export default defineEventHandler(async (event) => {
    requireCloudMutation(event);
    const session = await requireWorkspaceSession(event);
    const store = resolveWorkspaceStore(event);

    const parsed = BodySchema.safeParse(await readLimitedJsonBody(event));
    if (!parsed.success) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid workspace request' });
    }
    const workspaceId = parsed.data.id;

    if (!session.user?.id) {
        throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    }

    const targetSession = await resolveTargetWorkspaceSession(
        session,
        store,
        workspaceId
    );

    requireCan(targetSession, 'workspace.read', {
        kind: 'workspace',
        id: workspaceId,
    });

    // The session still carries the workspace being left; capture it before the
    // switch commits so stale portable handles can be revoked authoritatively.
    const previousWorkspaceId = session.workspace?.id;

    if (targetSession.role === 'owner' && templateHostEnabled(event)) {
        try {
            const { prepareDefaultOnActivation } = await import('../../workspace-templates/activate-default');
            await prepareDefaultOnActivation(event, targetSession);
        } catch {
            // A pending setup is resumable. It must never prevent selecting the workspace.
            console.warn('[templates] Default setup will resume when the workspace opens.', { workspaceId });
        }
    }

    await store.setActiveWorkspace({
        userId: session.user.id,
        workspaceId,
    });

    // Authoritative switch teardown, scoped to this user and the workspace
    // being left: the client's own DELETE runs after the session already
    // changed (and other tabs never send one), so the server revokes here.
    // Never workspace-wide — that would stop other users sharing the old
    // workspace.
    if (previousWorkspaceId && previousWorkspaceId !== workspaceId) {
        revokeHostActivationsForUserWorkspace(
            session.user.id,
            previousWorkspaceId,
            'workspace-switch'
        );
    }

    // Session cache includes workspace context; invalidate so the next session
    // fetch reflects this switch immediately.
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
