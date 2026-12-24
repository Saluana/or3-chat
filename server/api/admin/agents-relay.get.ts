/** What the admin page shows about the relay. Never the secret: OR3 doesn't have it. */
import { defineEventHandler, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../admin/api';
import { enforceGenericAdminRateLimit } from '../../admin/auth/rate-limit';
import { describeRelay } from '../../agents/relay-admin';

export default defineEventHandler(async event => {
    await requireAdminApiContext(event, { superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    enforceGenericAdminRateLimit(event, 'agents-relay-read');
    return describeRelay(event);
});
