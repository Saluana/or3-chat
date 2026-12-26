import { createError, defineEventHandler, getQuery, setResponseHeader } from 'h3';
import { templateSlug } from '~~/shared/workspace-templates/schema';
import { requireAdminApiContext } from '../../admin/api';
import { enforceGenericAdminRateLimit } from '../../admin/auth/rate-limit';
import { requireAdminEnabled } from '../../utils/admin/is-admin-enabled';
import { templateHostEnabled } from '../../workspace-templates/store';
import { readSiteDefault, reviewTemplate } from '../../workspace-templates/site-default';

export default defineEventHandler(async event => {
    requireAdminEnabled(event);
    enforceGenericAdminRateLimit(event);
    await requireAdminApiContext(event, { superAdminOnly: true });
    setResponseHeader(event, 'Cache-Control', 'no-store');
    if (!templateHostEnabled(event)) return { enabled: false as const };
    const query = getQuery(event);
    if (query.slug === undefined) {
        // A private admin console may have a different origin from the public site.
        const domain = process.env.OR3_PUBLIC_DOMAIN;
        const url = domain && URL.canParse('https://' + domain) ? new URL('https://' + domain) : null;
        const publicOrigin = url && url.host === domain && url.hostname !== 'localhost' ? url.origin : null;
        return { enabled: true as const, current: await readSiteDefault(event), publicOrigin };
    }
    const parsed = templateSlug.safeParse(query.slug);
    if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Enter a published template link.' });
    const { selection, snapshot } = await reviewTemplate(event, parsed.data);
    const { setup, services, pluginNames } = snapshot;
    return {
        enabled: true as const,
        preview: {
            ...selection, theme: setup.appearance.base, prompts: setup.prompts.map(({ title, text }) => ({ title, text })),
            plugins: setup.plugins.map(id => pluginNames?.[id] ?? id),
            connectors: services.map(service => service.name),
            disabledTools: setup.tools.filter(tool => !tool.included).length,
            models: !!setup.models,
        },
    };
});
