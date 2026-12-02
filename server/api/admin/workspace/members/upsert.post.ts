/**
 * @module server/api/admin/workspace/members/upsert.post
 *
 * Purpose:
 * Adds a new member or updates an existing member's role.
 */
import { parseAdminInput } from '../../../../admin/input';
import { createError, defineEventHandler, readBody } from 'h3';
import { z } from 'zod';
import { requireAdminApiContext } from '../../../../admin/api';
import { getWorkspaceAccessStore } from '../../../../admin/stores/registry';
import { invalidateSharedSessionCacheForIdentity } from '../../../../auth/session';
import { useRuntimeConfig } from '#imports';
import { resolveAdminWorkspaceTarget } from '../../../../admin/workspace-target';

const BodySchema = z.object({
    emailOrProviderId: z.string().min(1),
    role: z.enum(['owner', 'editor', 'viewer']),
    provider: z.string().optional(),
    workspaceId: z.string().min(1).optional(),
});

/**
 * POST /api/admin/workspace/members/upsert
 *
 * Purpose:
 * Add (invite) or update a user within the workspace.
 *
 * Behavior:
 * - Resolves an enrolled account by email or provider ID. Super admins may provision one.
 * - Sets the specified role.
 * - Idempotent for existing members.
 */
export default defineEventHandler(async (event) => {
    const context = await requireAdminApiContext(event, {
        ownerOnly: true,
        mutation: true,
        allowWorkspaceAdmin: true,
    });

    const body = parseAdminInput(BodySchema, await readBody(event));

    const workspaceId = resolveAdminWorkspaceTarget(
        context,
        body.workspaceId
    );

    const store = getWorkspaceAccessStore(event);
    const upsert = context.principal.kind === 'super_admin' ? store.upsertMember : store.upsertExistingMember;
    if (!upsert) {
        throw createError({ statusCode: 503, statusMessage: 'Update the workspace provider to manage existing members from this dashboard.' });
    }
    await upsert.call(store, {
        workspaceId,
        emailOrProviderId: body.emailOrProviderId,
        role: body.role,
        provider: body.provider,
    });

    invalidateSharedSessionCacheForIdentity({
        storeId:
            (useRuntimeConfig(event).sync as { provider?: string } | undefined)?.provider ||
            (useRuntimeConfig(event).public as { sync?: { provider?: string } }).sync?.provider ||
            'convex',
    });

    return { ok: true };
});
