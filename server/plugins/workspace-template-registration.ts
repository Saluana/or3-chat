import { randomUUID } from 'node:crypto';
import { getHeader, getRequestURL, getResponseHeader, getResponseStatus } from 'h3';
import { templateSlug } from '~~/shared/workspace-templates/schema';

// Associate a successful Basic Auth registration with the publishing page in that tab.
// The subject comes exclusively from the access cookie issued by the registration handler.
export default defineNitroPlugin((nitro) => {
    nitro.hooks.hook('beforeResponse', async (event, response) => {
        if (
            event.method !== 'POST' ||
            event.path.split('?')[0] !== '/api/basic-auth/register' ||
            getResponseStatus(event) !== 200 ||
            (response.body as { ok?: boolean } | undefined)?.ok !== true ||
            event.context.teamRegistration
        )
            return;
        const source = getHeader(event, 'referer');
        if (!source || !URL.canParse(source)) return;
        const url = new URL(source);
        if (url.origin !== (getHeader(event, 'origin') || getRequestURL(event).origin)) return;
        const config = useRuntimeConfig(event).public;
        if (config.authProvider !== 'basic-auth' || config.sync?.provider !== 'sqlite') return;
        const match = /^\/s\/([^/]+)\/?$/.exec(url.pathname);
        const slug = templateSlug.safeParse(match?.[1]);
        if (!slug.success) return;
        const headers = getResponseHeader(event, 'set-cookie');
        const cookies = Array.isArray(headers) ? headers.map(String) : [String(headers)];
        const scope = process.env.OR3_PLUGIN_DEV_COOKIE_SCOPE;
        const prefix = (scope ? 'or3_access_' + scope : 'or3_access') + '=';
        const token = cookies
            .find((cookie) => cookie.startsWith(prefix))
            ?.slice(prefix.length)
            .split(';')[0];
        const payload = token?.split('.')[1];
        if (!payload) return;
        const { sub } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub?: string };
        if (!sub) return;
        const { templateDb, freezeSetup } = await import('../workspace-templates/store');
        const db = templateDb();
        db.transaction(() => {
            const template = db
                .prepare(
                    'SELECT creator,snapshot FROM templates WHERE slug=? AND source NOT IN (SELECT source FROM template_blocks)',
                )
                .get(slug.data) as { creator: string; snapshot: string } | undefined;
            if (!template) return;
            const id = randomUUID();
            const snapshot = JSON.parse(template.snapshot);
            db.prepare('INSERT INTO template_uses(id,user,snapshot,created) VALUES (?,?,?,?)').run(
                id,
                sub,
                freezeSetup(snapshot),
                Date.now(),
            );
            db.prepare('INSERT INTO template_signups(subject,use_id,creator) VALUES (?,?,?)').run(
                sub,
                id,
                snapshot.official ? null : template.creator,
            );
        }).immediate();
    });
});
