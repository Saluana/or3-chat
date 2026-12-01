import { parseAdminInput } from '../../../admin/input';
import { createError, defineEventHandler, readBody } from 'h3';
import { z } from 'zod';
import { requireSignupInviteStore } from '../../../admin/signup-invites';

const Body = z.object({ id: z.string().min(1).max(128) }).strict();
export default defineEventHandler(async event => {
    const { store } = await requireSignupInviteStore(event, true);
    const body = parseAdminInput(Body, await readBody(event));
    const result = await store.revokeSignupInvite!(body);
    if (!result.ok) throw createError({ statusCode: result.reason === 'not_found' ? 404 : 409, statusMessage: 'Invitation is no longer pending' });
    return result;
});
