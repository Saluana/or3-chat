import { parseAdminInput } from '../../../../admin/input';
import { defineEventHandler, readBody, setResponseHeader } from 'h3';
import { z } from 'zod';
import { requireAdminApiContext } from '../../../../admin/api';
import { requireInviteActor, requireInviteStore, throwInviteMutationError } from '../../../../admin/workspace-invites';
import { requireAdminEnabled } from '../../../../utils/admin/is-admin-enabled';
import { resolveAdminWorkspaceTarget } from '../../../../admin/workspace-target';

const BodySchema = z.object({
    inviteId: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
});

export default defineEventHandler(async (event) => {
    requireAdminEnabled(event);

    const adminCtx = await requireAdminApiContext(event, {
        ownerOnly: true,
        mutation: true,
        allowWorkspaceAdmin: true,
    });
    setResponseHeader(event, 'Cache-Control', 'no-store');

    const body = parseAdminInput(BodySchema, await readBody(event));
    const workspaceId = resolveAdminWorkspaceTarget(
        adminCtx,
        body.workspaceId
    );
    const userId = await requireInviteActor(event, adminCtx, workspaceId, 'action');

    const config = useRuntimeConfig();
    const store = requireInviteStore(config.public.sync.provider, 'revokeInvite');

    try {
        await store.revokeInvite({
            workspaceId,
            inviteId: body.inviteId,
            revokedByUserId: userId,
        });
    } catch (error) {
        throwInviteMutationError(error, 'revokeInvite');
    }

    return { ok: true };
});
