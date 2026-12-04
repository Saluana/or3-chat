import { createError, defineEventHandler, getRouterParam } from 'h3';
import { templateSlug } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../../../workspace-templates/access';
import { countTemplate, published } from '../../../../workspace-templates/store';
import { requireCloudMutation } from '../../../../utils/security/cloud-mutation';

// Records a "Use this workspace" click for the publisher's stats; visitors may not be signed in yet.
export default defineEventHandler(async (event) => {
    requireTemplateHost(event);
    requireCloudMutation(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    if (!slug.success) throw createError({ statusCode: 404 });
    countTemplate((await published(event, slug.data)).workspaceId, 'starts');
    return { ok: true };
});
