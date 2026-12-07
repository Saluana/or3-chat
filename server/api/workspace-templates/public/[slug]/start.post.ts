import { defineEventHandler, getRouterParam } from 'h3';
import { templateSlug, templateTermsSchema } from '~~/shared/workspace-templates/schema';
import { requireTemplateHost } from '../../../../workspace-templates/access';
import { published, unavailable } from '../../../../workspace-templates/store';
import { issueSignupIntent } from '../../../../workspace-templates/signup';
import { requireCloudMutation } from '../../../../utils/security/cloud-mutation';
import { readLimitedJsonBody } from '../../../../utils/security/limited-json-body';

export default defineEventHandler(async event => {
    requireTemplateHost(event);
    requireCloudMutation(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    if (!slug.success) unavailable();
    const body = await readLimitedJsonBody<{ signup?: boolean; counted?: boolean; terms?: string } | null>(event);
    const { db, source, record } = await published(event, slug.data);
    if (body?.signup === true) issueSignupIntent(event, slug.data, record.intentKey, templateTermsSchema.safeParse(body.terms).data);
    if (body?.counted !== true) await db.commit({ increment: ['starts:' + source] });
    return { ok: true };
});
