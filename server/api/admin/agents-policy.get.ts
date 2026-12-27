import { defineEventHandler, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../admin/api';
import { enforceGenericAdminRateLimit } from '../../admin/auth/rate-limit';
import { resolveAdminDataDir } from '../../admin/auth/data-paths';
import { createInstanceAgentsPolicyStore } from '../../../shared/agents/server/instance-policy-store';

export default defineEventHandler(async event => {
    await requireAdminApiContext(event, { superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    enforceGenericAdminRateLimit(event, 'agents-policy-read');
    return createInstanceAgentsPolicyStore(resolveAdminDataDir()).read();
});
