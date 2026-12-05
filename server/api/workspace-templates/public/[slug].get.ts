import { defineEventHandler, getRouterParam } from 'h3';
import { templateSlug, type PublicTemplatePage } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../../workspace-templates/access';
import { published, unavailable } from '../../../workspace-templates/store';
export default defineEventHandler(async event => {
    requireTemplateHost(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    if (!slug.success) unavailable();
    const { db, source, value } = await published(event, slug.data, 'page');
    if (!value) unavailable();
    await db.commit({ increment: ['views:' + source] });
    return JSON.parse(value) as PublicTemplatePage;
});
