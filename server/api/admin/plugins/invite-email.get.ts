import { defineEventHandler, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../../admin/api';
import { enforceGenericAdminRateLimit } from '../../../admin/auth/rate-limit';
import { status } from '../../../invite-email/installation';

export default defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    await requireAdminApiContext(event, { superAdminOnly: true });
    enforceGenericAdminRateLimit(event, 'invite-email-read');
    return status();
});
