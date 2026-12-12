import { createError, defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { publicStorefront } from '../../../shop/access';
import { serveBannerImage } from '../../../shop/banner-images';
import { requireWorkspaceSession } from '../../workspaces/_helpers';
import { requireShopOpen } from '../../../shop/service';

export default defineEventHandler(async (event) => {
    setResponseHeader(event, 'Cache-Control', 'no-store');
    requireShopOpen(event);
    const session = await requireWorkspaceSession(event);
    if (!session.user?.id || !session.workspace?.id) throw createError({ statusCode: 401, statusMessage: 'Unauthorized' });
    return serveBannerImage(event, getRouterParam(event, 'id'), await publicStorefront());
});
