import { createError, defineEventHandler, getHeader, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../../admin/api';
import { enforceGenericAdminRateLimit } from '../../../admin/auth/rate-limit';
import { withAdminJournal } from '../../../admin/activity/journal';
import { applyChange, change } from '../../../invite-email/installation';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const { principal } = await requireAdminApiContext(event, { superAdminOnly: true, mutation: true });
    if (principal.kind !== 'super_admin') throw createError({ statusCode: 403 });
    enforceGenericAdminRateLimit(event, 'invite-email-write');
    if (getHeader(event, 'content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
        throw createError({ statusCode: 415 });
    const input = change.safeParse(await readLimitedJsonBody(event, 16384));
    if (!input.success) throw createError({ statusCode: 400, statusMessage: 'Check the package or sender settings.' });
    const actor = principal.username;
    const revision = await withAdminJournal({
        actor, action: 'invite-email.' + input.data.action, target: { kind: 'plugin', id: 'or3.cloudflare-invites' },
        before: { revision: input.data.expectedRevision },
    }, () => applyChange(input.data, actor), value => ({ revision: value }));
    return { revision };
});
