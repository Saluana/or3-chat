import { defineEventHandler } from 'h3';
import { templateOwner } from '../../workspace-templates/access';
import { templatePlugins, templateConnectors } from '../../workspace-templates/inventory';
import { readTemplateSnapshot, templateDb, templateLinkSuffix, templatePublication, templateStats } from '../../workspace-templates/store';
export default defineEventHandler(async (event) => {
    const { workspace, official, session } = await templateOwner(event);
    const [plugins, services] = await Promise.all([
        templatePlugins(event, workspace, true),
        templateConnectors(event, session),
    ]);
    const row = templatePublication(templateDb(), workspace);
    const previous = row && readTemplateSnapshot(row.snapshot);
    return {
        workspace,
        official,
        suffix: templateLinkSuffix(workspace, official),
        stats: templateStats(workspace),
        plugins: plugins.map(({ id, label, description }) => ({ id, label, description })),
        connectors: services.map(({ id, name }) => ({ id, label: name, description: '' })),
        previous: row && previous
            ? {
                slug: previous.slug, setup: previous.setup, page: previous.page, live: !!row.live, revision: row.revision,
                pluginNames: previous.pluginNames ?? {},
                connectorNames: Object.fromEntries(previous.setup.connectors.map((id, i) => [id, previous.services[i]?.name])),
            }
            : null,
    };
});
