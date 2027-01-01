import { createError, defineEventHandler, getHeader, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../../admin/api';
import { enforceGenericAdminRateLimit } from '../../../admin/auth/rate-limit';
import { readLimitedJsonBody } from '../../../utils/security/limited-json-body';
import { parseAdminInput } from '../../../admin/input';
import { remotePluginPolicy, saveRemotePluginPolicy } from '../../../admin/remote-plugins';

export default defineEventHandler(async event => {
    await requireAdminApiContext(event, { superAdminOnly: true, mutation: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (process.env.OR3_MAC_MANAGED_LOCAL !== 'true') throw createError({ statusCode: 404 });
    enforceGenericAdminRateLimit(event, 'remote-plugins-write');
    if (getHeader(event, 'content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        throw createError({ statusCode: 415 });
    }
    const policy = parseAdminInput(remotePluginPolicy, await readLimitedJsonBody(event, 16384), 'Choose who can use trusted plugins.');
    const users = (await import('../../../remote-workspace/identity')).remotePluginUsers();
    if (policy.mode !== 'selected') policy.selected = [];
    if (policy.selected.some(id => !users.some(user => user.id === id))) {
        throw createError({ statusCode: 409, statusMessage: 'The accounts changed. Refresh and try again.' });
    }
    saveRemotePluginPolicy(policy);
    return { ...policy, users };
});
