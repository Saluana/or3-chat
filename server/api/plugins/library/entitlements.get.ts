/**
 * @module server/api/plugins/library/entitlements.get
 *
 * The linked account's purchased releases, for the local Library view (task
 * 10.1). This is a read-only listing proxied through the server-held credential:
 * the browser never sees the Library token, and an unlinked user gets an empty
 * listing without a marketplace request.
 */
import { createError, defineEventHandler, getQuery } from 'h3';
import { z } from 'zod';
import { requireLibraryAccess } from '../../../admin/library/access';
import { libraryLinkServiceFor } from '../../../admin/library/route-support';

const Query = z.object({
    acquiredCursor: z.string().min(1).max(200).optional(),
    pluginCoverageCursor: z
        .string()
        .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/)
        .optional(),
    releaseId: z
        .string()
        .regex(/^rel_[A-Za-z0-9._:-]{1,100}$/)
        .optional(),
});

export default defineEventHandler(async (event) => {
    const { userId } = await requireLibraryAccess(event);

    const query = Query.safeParse(getQuery(event));
    if (!query.success)
        throw createError({ statusCode: 400, statusMessage: 'Invalid Library query' });
    const { service } = await libraryLinkServiceFor(event);
    return await service.entitlements(userId, query.data);
});
