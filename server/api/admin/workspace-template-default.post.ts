import { createError, defineEventHandler } from 'h3';
import { z } from 'zod';
import { templateSlug, unpublishSchema } from '~~/shared/workspace-templates/schema';
import { requireAdminApiContext } from '../../admin/api';
import { enforceGenericAdminRateLimit } from '../../admin/auth/rate-limit';
import { requireAdminEnabled } from '../../utils/admin/is-admin-enabled';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireTemplateHost } from '../../workspace-templates/access';
import { saveSiteDefault } from '../../workspace-templates/site-default';

const revision = unpublishSchema.shape.revision;
const input = z.object({
    expected: revision.nullable(),
    next: z.object({ slug: templateSlug, revision }).strict().nullable(),
}).strict();

export default defineEventHandler(async event => {
    requireAdminEnabled(event);
    enforceGenericAdminRateLimit(event);
    await requireAdminApiContext(event, { superAdminOnly: true, mutation: true });
    requireTemplateHost(event);
    const parsed = input.safeParse(await readLimitedJsonBody(event));
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Review the template and try again.' });
    return { current: await saveSiteDefault(event, parsed.data.expected, parsed.data.next) };
});
