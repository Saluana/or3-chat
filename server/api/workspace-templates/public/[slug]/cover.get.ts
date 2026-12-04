import { createError, defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { templateSlug } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../../../workspace-templates/access';
import { published } from '../../../../workspace-templates/store';

export default defineEventHandler(async (event) => {
    requireTemplateHost(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    const cover = slug.success ? (await published(event, slug.data)).page.cover : null;
    if (!cover) throw createError({ statusCode: 404 });
    setResponseHeader(event, 'Content-Type', 'image/webp');
    setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
    return Buffer.from(cover.slice(cover.indexOf(',') + 1), 'base64');
});
