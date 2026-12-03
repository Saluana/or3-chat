import { defineEventHandler } from 'h3';
import { templateOwner } from '../../workspace-templates/access';
import { templatePlugins, templateConnectors } from '../../workspace-templates/inventory';
import { templateDb, type Snapshot } from '../../workspace-templates/store';
export default defineEventHandler(async (event) => {
    const { workspace, official, session, user } = await templateOwner(event);
    const [plugins, services] = await Promise.all([
        templatePlugins(event, workspace),
        templateConnectors(event, session),
    ]);
    const db = templateDb();
    const row = db.prepare('SELECT snapshot FROM templates WHERE source=?').get(workspace) as
        { snapshot: string } | undefined;
    const previous: Snapshot | null = row ? JSON.parse(row.snapshot) : null;
    const referral = db
        .prepare('SELECT count(*) AS total FROM template_signups WHERE creator=?')
        .get(user) as { total: number };
    return {
        workspace,
        official,
        referrals: referral.total,
        plugins: plugins.map(({ id, label, description }) => ({ id, label, description })),
        connectors: services.map(({ id, name }) => ({ id, label: name, description: '' })),
        previous: previous && { slug: previous.slug, setup: previous.setup, page: previous.page },
    };
});
