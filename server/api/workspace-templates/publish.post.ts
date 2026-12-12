import { randomBytes, randomUUID } from 'node:crypto';
import { discardMedia, mapTemplateMedia, prepareMedia } from '../../workspace-templates/public-media';
import { GENERATED_THEME_METADATA } from '../../../app/theme/_shared/theme-manifest.generated';
import { defineEventHandler, createError } from 'h3';
import { publicTemplatePage, isTemplateHighlightIncluded, maxPublishBytes, maxTemplateSlugLength, publishSchema, templateSlug } from '~~/shared/workspace-templates/schema';
import { templateOwner } from '../../workspace-templates/access';
import { templatePlugins, templateConnectors } from '../../workspace-templates/inventory';
import { parseRecord, templateStore, templateLinkSuffix, type PublicationRecord, type Snapshot } from '../../workspace-templates/store';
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
    const [plugins, connectors] = await Promise.all([
        templatePlugins(event, workspace),
        templateConnectors(event, session),
    ]);
    const pluginNames = Object.create(null) as Record<string, string>;
    for (const id of input.setup.plugins) {
        const available = plugins.find((p) => p.id === id);
        if (!available)
            throw createError({
                statusCode: 409,
                statusMessage: 'Remove the unavailable plugin in template setup and try again.',
            });
        pluginNames[id] = available.label;
    }
    const managed = plugins.filter((plugin) => !plugin.source && input.setup.plugins.includes(plugin.id)).map((plugin) => plugin.id);
    if ((input.setup.optionalPlugins ?? []).some((id) => !managed.includes(id)) ||
        Object.keys(input.setup.pluginDescriptions ?? {}).some((id) => !input.setup.plugins.includes(id)))
        throw createError({ statusCode: 400, statusMessage: 'Reload the template editor and choose its plugins again.' });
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
    const db = templateStore(event);
    const pubKey = 'pub:' + workspace;
    const blockKey = 'block:' + workspace;
    const [raw, blocked] = await db.read([pubKey, blockKey]);
    if (blocked) throw createError({ statusCode: 403, statusMessage: 'Publishing is disabled for this workspace.' });
    const previous = parseRecord<PublicationRecord>(raw);
    if (previous?.official && !official)
        throw createError({ statusCode: 403, statusMessage: 'Site admin access is required to change an official link.' });
    const conflict = () => createError({ statusCode: 409, statusMessage: 'This template changed. Reload the page to review it.' });
    if ((previous?.revision ?? null) !== revision) throw conflict();
    const slug = previous?.live ? previous.slug : input.slug.endsWith(suffix) ? input.slug : input.slug + suffix;
    if (!templateSlug.safeParse(slug).success)
        throw createError({ statusCode: 400, statusMessage: `Shorten the editable part of the link to ${maxTemplateSlugLength - suffix.length} characters.` });
    const slugKey = 'slug:' + slug;
    const [holder] = await db.read([slugKey]);
    if (holder && holder !== workspace) throw createError({ statusCode: 409, statusMessage: 'Choose a different link. This one is already in use.' });
    const images = await prepareMedia(input.page, previous);
    const snapshot: Snapshot = { ...input, page: images.page, slug, official: previous?.live ? previous.official : official, creator: user, pluginNames, services };
    const record: PublicationRecord = {
        slug, live: true, official: snapshot.official, revision: randomBytes(32).toString('hex'),
        intentKey: previous?.intentKey ?? randomUUID(), slots: images.slots, media: images.media,
    };
    const base = '/api/workspace-templates/public/' + slug;
    const page = mapTemplateMedia(publicTemplatePage(images.page, input.setup.appearance),
        (slot, digest) => base + (slot === 'cover' ? '/cover' : '/media/' + slot) + '?v=' + digest);
    const set: Record<string, string | null> = {
        [pubKey]: JSON.stringify(record), [slugKey]: workspace,
        ['setup:' + workspace]: JSON.stringify(snapshot), ['page:' + workspace]: JSON.stringify(page),
    };
    if (previous && previous.slug !== slug) set['slug:' + previous.slug] = null;
    const saved = await db.commit({ checks: { [pubKey]: raw ?? null, [blockKey]: null, [slugKey]: holder ?? null }, set });
    if (!saved) { await discardMedia(images.staged); throw conflict(); }
    await discardMedia(Object.entries(previous?.media ?? {}).filter(([hash]) => !images.media[hash]).map(([, ref]) => ref));
    return { slug, revision: record.revision };
});
