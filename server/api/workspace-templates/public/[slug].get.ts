import { createError, defineEventHandler, getRouterParam } from 'h3';
import { publicTemplatePage, templateSlug } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../../workspace-templates/access';
import { published } from '../../../workspace-templates/store';
export default defineEventHandler((event) => {
    requireTemplateHost(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    if (!slug.success) throw createError({ statusCode: 404 });
    const { page, setup } = published(slug.data);
    return publicTemplatePage(page, setup.appearance);
});
