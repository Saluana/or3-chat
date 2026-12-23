import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { z } from 'zod';
import { requireAdminApiContext } from '../../admin/api';
import { enforceGenericAdminRateLimit } from '../../admin/auth/rate-limit';
import { resolveAdminDataDir } from '../../admin/auth/data-paths';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { createInstanceAgentsPolicyStore } from '../../../shared/agents/server/instance-policy-store';

const Body = z.object({ experimentalAgentsEnabled: z.boolean() }).strict();

export default defineEventHandler(async event => {
    await requireAdminApiContext(event, { superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    enforceGenericAdminRateLimit(event, 'agents-policy-write');
    const parsed = Body.safeParse(await readLimitedJsonBody(event, 1024));
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Choose on or off for Agents.' });
    return createInstanceAgentsPolicyStore(resolveAdminDataDir())
        .setEnabled(parsed.data.experimentalAgentsEnabled);
});
