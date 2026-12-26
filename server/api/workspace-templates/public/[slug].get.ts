import { defineEventHandler, getRouterParam } from 'h3';
import { templateSlug, type PublicTemplatePage } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../../workspace-templates/access';
import { published, unavailable } from '../../../workspace-templates/store';
import { getClientIp, normalizeProxyTrustConfig } from '../../../utils/net/request-identity';
import { checkAndRecordSyncRateLimit } from '../../../utils/sync/rate-limiter';

export default defineEventHandler(async event => {
    requireTemplateHost(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    if (!slug.success) unavailable();
    const { db, source, value } = await published(event, slug.data, 'page');
    if (!value) unavailable();
    // Keep pages readable even when a client exhausts its analytics budget.
    const proxy = normalizeProxyTrustConfig(useRuntimeConfig(event).security.proxy);
    const ip = getClientIp(event, proxy) || 'unknown';
    if (checkAndRecordSyncRateLimit(ip, 'workspace:template:view').allowed) {
        await db.commit({ increment: ['views:' + source] });
    }
    return JSON.parse(value) as PublicTemplatePage;
});
