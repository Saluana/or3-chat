import { notifyInviteCreated } from '../../../../auth/invite-created';
import { parseAdminInput } from '../../../../admin/input';
import { createError, defineEventHandler, readBody, setResponseHeader } from 'h3';
import { z } from 'zod';
import { requireAdminApiContext } from '../../../../admin/api';
import { requireInviteActor, requireInviteStore, throwInviteMutationError } from '../../../../admin/workspace-invites';
import { createInviteToken, hashInviteToken } from '../../../../auth/invite-token';
import { requireAdminEnabled } from '../../../../utils/admin/is-admin-enabled';
import { resolveAdminWorkspaceTarget } from '../../../../admin/workspace-target';

const BodySchema = z.object({
    email: z.string().email().max(320),
    role: z.enum(['owner', 'editor', 'viewer']).default('viewer'),
    expiresInSeconds: z.number().int().min(60).max(60 * 60 * 24 * 30).optional(),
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
    const invitedByUserId = await requireInviteActor(event, adminCtx, workspaceId, 'invite');

    const config = useRuntimeConfig();
    const authConfig = config.auth as { invite?: { tokenSecret?: string; tokenTtlSeconds?: number } };
    const secret = authConfig.invite?.tokenSecret;
    if (!secret) {
        throw createError({
            statusCode: 503,
            statusMessage: 'Invite token secret not configured',
        });
    }

    const store = requireInviteStore(config.public.sync.provider, 'createInvite');

    const nowSeconds = Math.floor(Date.now() / 1000);
    const ttlSeconds = body.expiresInSeconds ?? Math.max(60, Number(authConfig.invite?.tokenTtlSeconds ?? 7 * 24 * 60 * 60));
    const expiresAt = nowSeconds + ttlSeconds;

    const email = body.email.trim().toLowerCase();

    const token = createInviteToken(
        {
            workspaceId,
            email,
            exp: expiresAt,
        },
        secret
    );

    let created;
    try {
        created = await store.createInvite({
            workspaceId,
            email,
            role: body.role,
            invitedByUserId,
            expiresAt,
            tokenHash: hashInviteToken(token),
        });
    } catch (error) {
        throwInviteMutationError(error, 'createInvite');
    }

    const inviteUrl = `/?invite=${encodeURIComponent(token)}`;
    // An admin-only session can attribute an invite to the workspace owner
    // for storage. Never present that owner or an admin login as the sender.
    const actor = adminCtx.session?.user;
    const displayName = actor?.id === invitedByUserId ? actor.displayName?.trim() : undefined;
    const inviterDisplayName = displayName && displayName.length <= 80 &&
        !/[@\p{Cc}\p{Bidi_Control}]|https?:|www\./iu.test(displayName) ? displayName : undefined;
    await notifyInviteCreated({
        ...(inviterDisplayName ? { inviterDisplayName } : {}),
        kind: 'workspace', inviteId: created.inviteId, email, workspaceId, invitedByUserId, role: body.role,
        expiresAt: expiresAt * 1000, inviteUrl,
    });
    return {
        ok: true,
        invite: {
            id: created.inviteId,
            email,
            role: body.role,
            expiresAt,
            token,
            inviteUrl,
        },
    };
});
