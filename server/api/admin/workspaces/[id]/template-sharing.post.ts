import { createError, defineEventHandler, getRouterParam } from 'h3';
import { requireAdminApiContext } from '../../../../admin/api';
import { enforceGenericAdminRateLimit } from '../../../../admin/auth/rate-limit';
import { requireAdminEnabled } from '../../../../utils/admin/is-admin-enabled';
import { requireTemplateHost } from '../../../../workspace-templates/access';
import { templateDb } from '../../../../workspace-templates/store';
import { readLimitedJsonBody } from '../../../../utils/security/limited-json-body';

export default defineEventHandler(async (event) => {
    requireAdminEnabled(event);
    requireTemplateHost(event);
    enforceGenericAdminRateLimit(event);
    await requireAdminApiContext(event, { mutation: true, superAdminOnly: true });
    const workspace = getRouterParam(event, 'id');
    const body = await readLimitedJsonBody<{ enabled?: unknown } | null>(event);
    if (!workspace || typeof body?.enabled !== 'boolean') throw createError({ statusCode: 400 });
    const db = templateDb();
    if (body.enabled) db.prepare('DELETE FROM template_blocks WHERE source=?').run(workspace);
    else db.prepare('INSERT OR IGNORE INTO template_blocks VALUES (?)').run(workspace);
    return { enabled: body.enabled };
});
