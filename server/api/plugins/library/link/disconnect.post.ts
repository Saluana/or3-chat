/**
 * @module server/api/plugins/library/link/disconnect.post
 *
 * Disconnect this server from the signed-in user's marketplace Library. The
 * local credential stops being used immediately; central revocation is
 * attempted and retried by the status route if the marketplace is unreachable.
 */
import { defineEventHandler } from 'h3';
import { requireLibraryAccess } from '../../../../admin/library/access';
import { libraryLinkServiceFor } from '../../../../admin/library/route-support';
import { requireCloudMutation } from '../../../../utils/security/cloud-mutation';

export default defineEventHandler(async (event) => {
    requireCloudMutation(event);
    const { userId } = await requireLibraryAccess(event);

    const { service } = await libraryLinkServiceFor(event);
    const result = await service.disconnect(userId);
    if (!result.ok) return { error: result.failure };
    return result.value;
});
