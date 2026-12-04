import { createError, defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { publicTemplatePage, templateSlug } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../../../../workspace-templates/access';
import { mapTemplateMedia } from '../../../../../workspace-templates/public-media';
import { published } from '../../../../../workspace-templates/store';

export default defineEventHandler(async (event) => {
    requireTemplateHost(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    const key = getRouterParam(event, 'key');
    if (!slug.success || !key || !/^(?:icon|section-[\w-]{1,40}(?:\.\d)?)$/.test(key))
        throw createError({ statusCode: 404 });
    const { page } = await published(event, slug.data);
    let media: string | undefined;
    mapTemplateMedia(publicTemplatePage(page), (id, data) => {
        if (id === key) media = data;
        return '';
    });
    if (!media) throw createError({ statusCode: 404 });
    setResponseHeader(event, 'Content-Type', media.startsWith('data:image/gif;') ? 'image/gif' : 'image/webp');
    setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
    return Buffer.from(media.slice(media.indexOf(',') + 1), 'base64');
});
