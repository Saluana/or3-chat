import { parseAdminInput } from '../../../../admin/input';
import { defineEventHandler, getQuery, setResponseHeader } from 'h3';
import { z } from 'zod';
import { requireAdminApiContext } from '../../../../admin/api';
import { INVITES_UNAVAILABLE, isMissingInviteFunction, requireInviteStore } from '../../../../admin/workspace-invites';
import { requireAdminEnabled } from '../../../../utils/admin/is-admin-enabled';
import { resolveAdminWorkspaceTarget } from '../../../../admin/workspace-target';

const QuerySchema = z.object({
    status: z.enum(['pending', 'accepted', 'revoked', 'expired']).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
    workspaceId: z.string().min(1).optional(),
});

export default defineEventHandler(async (event) => {
    requireAdminEnabled(event);

    const adminCtx = await requireAdminApiContext(event, {
        ownerOnly: true,
        allowWorkspaceAdmin: true,
    });
    setResponseHeader(event, 'Cache-Control', 'no-store');

    const query = parseAdminInput(QuerySchema, getQuery(event), 'Invalid query');
    const workspaceId = resolveAdminWorkspaceTarget(
        adminCtx,
        query.workspaceId
    );

    const config = useRuntimeConfig();
    const store = requireInviteStore(config.public.sync.provider, 'listInvites');

    let invites;
    try {
        invites = await store.listInvites({
            workspaceId,
            status: query.status,
            limit: query.limit,
        });
    } catch (error) {
        if (
            isMissingInviteFunction(error, 'listInvitesInternal') ||
            isMissingInviteFunction(error, 'listInvites')
        ) {
            return {
                invites: [],
                unavailable: true,
                message: INVITES_UNAVAILABLE,
            };
        }
        throw error;
    }

    return { invites };
});
