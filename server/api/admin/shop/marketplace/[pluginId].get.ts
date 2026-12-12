import { createError, defineEventHandler, getQuery, setResponseHeader } from 'h3';
import { requireAdminApiContext } from '../../../../admin/api';
import { reviewMarketplacePlugin } from '../../../../shop/marketplace';
import { shopPluginId } from '../../../../shop/route';

export type AdminShopReview = Awaited<ReturnType<typeof reviewMarketplacePlugin>> & { workspaceId: string | null };

/** Everything an administrator decides on before one exact release is added to the Shop. Changes nothing. */
export default defineEventHandler(async (event) => {
    const context = await requireAdminApiContext(event, { ownerOnly: true, superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const { version } = getQuery(event);
    if (version !== undefined && (typeof version !== 'string' || !/^[0-9A-Za-z.+-]{1,64}$/.test(version))) {
        throw createError({ statusCode: 400, statusMessage: 'Invalid version' });
    }
    return { ...(await reviewMarketplacePlugin(shopPluginId(event), version)), workspaceId: context.session?.workspace?.id ?? null };
});
