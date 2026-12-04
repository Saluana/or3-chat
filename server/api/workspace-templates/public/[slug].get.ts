import { createError, defineEventHandler, getRouterParam } from 'h3';
import { publicTemplatePage, templateSlug } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../../workspace-templates/access';
import { countTemplate, published } from '../../../workspace-templates/store';
import { mapTemplateMedia } from '../../../workspace-templates/public-media';
export default defineEventHandler(async (event) => {
    requireTemplateHost(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    if (!slug.success) throw createError({ statusCode: 404 });
    const { page, setup, workspaceId } = await published(event, slug.data);
    countTemplate(workspaceId, 'views');
    const base = '/api/workspace-templates/public/' + slug.data;
    return mapTemplateMedia(publicTemplatePage(page, setup.appearance),
        (key) => base + (key === 'cover' ? '/cover' : '/media/' + key));
});
