import { GENERATED_THEME_METADATA } from '../../../app/theme/_shared/theme-manifest.generated';
import { createHash } from 'node:crypto';
import { defineEventHandler, createError } from 'h3';
import { publishSchema } from '~~/shared/workspace-templates/schema';
import { templateOwner } from '../../workspace-templates/access';
import { templatePlugins, templateConnectors } from '../../workspace-templates/inventory';
import { templateDb, type Snapshot } from '../../workspace-templates/store';
import { readLimitedJsonBody } from '../../utils/security/limited-json-body';
import { requireCloudMutation } from '../../utils/security/cloud-mutation';
export default defineEventHandler(async (event) => {
    requireCloudMutation(event);
    const { official, session, user, workspace } = await templateOwner(event);
    const parsed = publishSchema.safeParse(await readLimitedJsonBody(event, 1_100_000));
    if (!parsed.success)
        throw createError({ statusCode: 400, statusMessage: 'Check your page details and selections.' });
    const input = parsed.data;
    if (input.workspaceId !== workspace)
        throw createError({ statusCode: 409, statusMessage: 'The active workspace changed.' });
    const site = useRuntimeConfig(event).public.or3.site;
    if (
        !GENERATED_THEME_METADATA.some((theme) => theme.name === input.setup.appearance.base) ||
        site.disabledThemes.includes(input.setup.appearance.base)
    )
        throw createError({ statusCode: 409, statusMessage: 'Choose an available theme.' });
    if (input.page.cover) {
        const bytes = Buffer.from(input.page.cover.split(',')[1]!, 'base64');
        if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP')
            throw createError({ statusCode: 400, statusMessage: 'Choose a valid cover image.' });
    }
    const [plugins, connectors] = await Promise.all([
        templatePlugins(event, workspace),
        templateConnectors(event, session),
    ]);
    const releases: Record<string, string> = Object.create(null);
    for (const id of input.setup.plugins) {
        const available = plugins.find((p) => p.id === id);
        if (!available)
            throw createError({
                statusCode: 409,
                statusMessage: 'A selected plugin is no longer available.',
            });
        releases[id] = available.release;
    }
    const services = input.setup.connectors.map((id) => {
        const service = connectors.find((c) => c.id === id);
        if (!service)
            throw createError({
                statusCode: 409,
                statusMessage: 'A selected connector is no longer available.',
            });
        return { name: service.name, url: service.url, signIn: service.signIn };
    });
    const included = new Set([
        ...input.setup.plugins.map((x) => 'plugins/' + x),
        ...input.setup.connectors.map((x) => 'connectors/' + x),
        ...input.setup.prompts.map((x) => 'prompts/' + x.id),
        ...input.setup.tools.filter((x) => x.included).map((x) => 'tools/' + x.name),
    ]);
    if (input.page.features.some((f) => !included.has(f.key)))
        throw createError({ statusCode: 400, statusMessage: 'Feature an included item.' });
    const suffix = '-' + createHash('sha256').update(workspace).digest('hex').slice(0, 8);
    const db = templateDb();
    return db
        .transaction(() => {
            if (db.prepare('SELECT 1 FROM template_blocks WHERE source=?').get(workspace))
                throw createError({
                    statusCode: 403,
                    statusMessage: 'Publishing is disabled for this workspace.',
                });
            const previous = db
                .prepare(
                    "SELECT slug,json_extract(snapshot,'$.official') AS official FROM templates WHERE source=?",
                )
                .get(workspace) as { slug: string; official: number } | undefined;
            if (previous?.official && !official)
                throw createError({
                    statusCode: 403,
                    statusMessage: 'Site admin access is required to change an official link.',
                });
            const slug =
                previous?.slug ??
                (official || input.slug.endsWith(suffix)
                    ? input.slug
                    : input.slug.slice(0, 70).replace(/-$/, '') + suffix);
            const snapshot: Snapshot = {
                ...input,
                slug,
                official: previous ? !!previous.official : official,
                creator: user,
                releases,
                services,
            };
            if (db.prepare('SELECT 1 FROM templates WHERE slug=? AND source!=?').get(slug, workspace))
                throw createError({ statusCode: 409, statusMessage: 'That link is already in use.' });
            db.prepare(
                'INSERT INTO templates VALUES (?,?,?,?) ON CONFLICT(source) DO UPDATE SET creator=excluded.creator,snapshot=excluded.snapshot',
            ).run(slug, workspace, user, JSON.stringify(snapshot));
            return { slug };
        })
        .immediate();
});
