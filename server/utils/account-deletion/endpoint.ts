import { createError, getRequestHeader, setResponseHeader, type H3Event } from 'h3';
import { z } from 'zod';
import { requireSession, requireCan } from '../../auth/can';
import { resolveSessionContext } from '../../auth/session';
import { requireSameOriginMutation } from '../security/mutation-guard';
import { readLimitedJsonBody } from '../security/limited-json-body';
import { requireDeletionService } from './registry';

export const previewBody = z.object({}).strict();
export const confirmationBody = z.object({
    confirmation: z.string().regex(/^[\w-]{43}$/),
    phrase: z.literal('DELETE MY ACCOUNT'),
    reauth: z.string().min(1).max(1024).optional(),
}).strict();

export async function accountRequest<T>(event: H3Event, schema: z.ZodType<T>) {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    requireSameOriginMutation(event, {
        intentHeader: 'x-or3-cloud-intent', intentValue: 'mutation', requireJson: true,
    });
    const service = requireDeletionService();
    const session = await resolveSessionContext(event);
    requireSession(session);
    const { user, provider, providerUserId } = session;
    if (!user?.id || !provider || !providerUserId) {
        throw createError({ statusCode: 401, statusMessage: 'Sign in to continue' });
    }
    if (getRequestHeader(event, 'x-or3-account-id') !== user.id) {
        throw createError({ statusCode: 409, statusMessage: 'Account changed. Sign in again.' });
    }
    // Account closure is independent of ownership of the selected workspace.
    requireCan(session, 'account.delete', { kind: 'account', id: user.id });
    const body = schema.safeParse(await readLimitedJsonBody(event, 8192));
    if (!body.success) throw createError({ statusCode: 400, statusMessage: 'Invalid account deletion request' });
    return { service, subject: { userId: user.id, providerId: provider, providerUserId }, body: body.data };
}
