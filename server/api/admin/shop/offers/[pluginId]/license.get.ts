import { createError, defineEventHandler, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../../../../admin/api';
import { installedRelease } from '../../../../../shop/release';
import { shopPluginId } from '../../../../../shop/route';

export default defineEventHandler(async (event) => {
    await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const release = await installedRelease(shopPluginId(event));
    if (typeof release === 'string') throw createError({ statusCode: 404, statusMessage: 'Install the approved release to read its license.' });
    return {
        ...release.license,
        releaseId: release.approved.releaseId,
        packageTreeSha256: release.approved.packageTreeSha256,
    };
});
