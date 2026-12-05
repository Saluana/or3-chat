import { GENERATED_THEME_METADATA } from '../../../app/theme/_shared/theme-manifest.generated';
import { defineEventHandler, createError } from 'h3';
import { isTemplateHighlightIncluded, maxPublishBytes, maxTemplateSlugLength, publishSchema, templateSlug } from '~~/shared/workspace-templates/schema';
import { templateOwner } from '../../workspace-templates/access';
import { templatePlugins, templateConnectors } from '../../workspace-templates/inventory';
import { templateDb, templateLinkSuffix, templatePublication, templateRevision, type Snapshot } from '../../workspace-templates/store';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
export default defineEventHandler(async (event) => {
    requireCloudMutation(event);
    const { official, session, user, workspace } = await templateOwner(event);
    const parsed = publishSchema.safeParse(await readLimitedJsonBody(event, maxPublishBytes));
    if (!parsed.success)
        throw createError({ statusCode: 400, statusMessage: 'Reopen the template editor and fix the issues listed by Publish.' });
    const { revision, ...input } = parsed.data;
    if (input.workspaceId !== workspace)
        throw createError({ statusCode: 409, statusMessage: 'Switch back to the source workspace and reopen the editor.' });
    const site = useRuntimeConfig(event).public.or3.site;
    if (
        !GENERATED_THEME_METADATA.some((theme) => theme.name === input.setup.appearance.base) ||
        site.disabledThemes.includes(input.setup.appearance.base)
    )
        throw createError({ statusCode: 409, statusMessage: 'Choose an available theme.' });
    const features = input.page.sections.flatMap((section) => (section.type === 'features' ? section.items : []));
    const images = [
        input.page.cover,
        input.page.icon,
        ...features.map((item) => item.icon),
        ...input.page.sections.flatMap((section) =>
            section.type === 'media' ? [section.image] : section.type === 'gallery' ? section.items.map((item) => item.image) : [],
        ),
    ];
    for (const image of images) {
        if (!image?.startsWith('data:')) continue;
        const bytes = Buffer.from(image.split(',')[1]!, 'base64');
        const webp = bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
        // The schema only lets screenshots declare GIF.
        const gif = image.startsWith('data:image/gif;') && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6));
        if (image.startsWith('data:image/gif;') ? !gif : !webp)
            throw createError({ statusCode: 400, statusMessage: 'Choose a valid WebP or GIF image.' });
    }
    const [plugins, connectors] = await Promise.all([
        templatePlugins(event, workspace),
        templateConnectors(event, session),
    ]);
    const releases = Object.create(null) as Record<string, string>;
    const pluginNames = Object.create(null) as Record<string, string>;
    for (const id of input.setup.plugins) {
        const available = plugins.find((p) => p.id === id);
        if (!available)
            throw createError({
                statusCode: 409,
                statusMessage: 'Remove the unavailable plugin in template setup and try again.',
            });
        releases[id] = available.release;
        pluginNames[id] = available.label;
    }
    const services = input.setup.connectors.map((id) => {
        const service = connectors.find((c) => c.id === id);
        if (!service)
            throw createError({
                statusCode: 409,
                statusMessage: 'Remove the unavailable connector in template setup and try again.',
            });
        return { name: service.name, url: service.url, signIn: service.signIn };
    });
    if (new Set(services.map((service) => service.url)).size !== services.length)
        throw createError({ statusCode: 400, statusMessage: 'Select each connector only once.' });
    const included = new Set([
        ...input.setup.plugins.map((x) => 'plugins/' + x),
        ...input.setup.connectors.map((x) => 'connectors/' + x),
        ...input.setup.prompts.map((x) => 'prompts/' + x.id),
        ...input.setup.tools.filter((x) => x.included).map((x) => 'tools/' + x.name),
    ]);
    if (features.some((f) => !isTemplateHighlightIncluded(f.key, included)))
        throw createError({ statusCode: 400, statusMessage: 'Remove the highlight or select the item it features in template setup.' });
    const suffix = templateLinkSuffix(workspace, official);
    const db = templateDb();
    return db
        .transaction(() => {
            if (db.prepare('SELECT 1 FROM template_blocks WHERE source=?').get(workspace))
                throw createError({
                    statusCode: 403,
                    statusMessage: 'Publishing is disabled for this workspace.',
                });
            const previous = templatePublication(db, workspace);
            if (previous?.official && !official)
                throw createError({
                    statusCode: 403,
                    statusMessage: 'Site admin access is required to change an official link.',
                });
            if ((previous?.revision ?? null) !== revision)
                throw createError({ statusCode: 409, statusMessage: 'This template changed. Reload the page to review it.' });
            const slug = previous?.live
                ? previous.slug
                : input.slug.endsWith(suffix) ? input.slug : input.slug + suffix;
            if (!templateSlug.safeParse(slug).success)
                throw createError({
                    statusCode: 400,
                    statusMessage: `Shorten the editable part of the link to ${maxTemplateSlugLength - suffix.length} characters.`,
                });
            const snapshot: Snapshot = {
                ...input,
                slug,
                official: previous?.live ? !!previous.official : official,
                creator: user,
                releases,
                pluginNames,
                services,
            };
            if (db.prepare('SELECT 1 FROM templates WHERE slug=? AND source!=?').get(slug, workspace))
                throw createError({ statusCode: 409, statusMessage: 'Choose a different link. This one is already in use.' });
            const saved = JSON.stringify(snapshot);
            db.prepare(
                'INSERT INTO templates VALUES (?,?,?,?) ON CONFLICT(source) DO UPDATE SET slug=excluded.slug,creator=excluded.creator,snapshot=excluded.snapshot',
            ).run(slug, workspace, user, saved);
            db.prepare('DELETE FROM template_unpublished WHERE source=?').run(workspace);
            return { slug, revision: templateRevision(saved, true) };
        })
        .immediate();
});
