/**
 * @module server/api/plugins/library/link.get
 *
 * The signed-in user's own Library link state. Polling happens here when a
 * pairing attempt is due, so the browser receives only the comparison code, the
 * verification URL and the linked account summary — never the polling secret or
 * the local credential.
 */
import { defineEventHandler } from 'h3';
import { requireLibraryAccess } from '../../../admin/library/access';
import { libraryLinkServiceFor } from '../../../admin/library/route-support';

export default defineEventHandler(async (event) => {
    const { userId } = await requireLibraryAccess(event);

    const { service } = await libraryLinkServiceFor(event);
    return await service.status(userId);
});
