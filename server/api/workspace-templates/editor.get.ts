import { readWorkspaceModels } from '../../utils/chat/workspace-models';
import { defineEventHandler } from 'h3';
import { templateOwner } from '../../workspace-templates/access';
import { templatePluginLabel } from '../../shop/templates';
import { templatePlugins, templateConnectors } from '../../workspace-templates/inventory';
import { editorMedia } from '../../workspace-templates/public-media';
import { parseRecord, templateStore, templateLinkSuffix, templateStats, type Snapshot, type PublicationRecord } from '../../workspace-templates/store';
export default defineEventHandler(async (event) => {
    const { workspace, official, session } = await templateOwner(event);
    const [plugins, services, models] = await Promise.all([
        templatePlugins(event, workspace, true),
        templateConnectors(event, session),
        readWorkspaceModels(event, workspace),
    ]);
    const [pub, setup] = await templateStore(event).read(['pub:' + workspace, 'setup:' + workspace]);
    const row = parseRecord<PublicationRecord>(pub);
    const previous = parseRecord<Snapshot>(setup);
    return {
        workspace, models,
        official,
        suffix: templateLinkSuffix(workspace, official),
        stats: await templateStats(event, workspace),
        plugins: await Promise.all(plugins.map(async ({ id, label, description, source }) => ({ id, label, description, canBeOptional: !source, ...(await templatePluginLabel(event, id)) }))),
        connectors: services.map(({ id, name }) => ({ id, label: name, description: '' })),
        previous: row && previous
            ? {
                slug: previous.slug, setup: previous.setup, page: await editorMedia(previous.page, row), live: !!row.live, revision: row.revision,
                pluginNames: previous.pluginNames ?? {},
                connectorNames: Object.fromEntries(previous.setup.connectors.map((id, i) => [id, previous.services[i]?.name])),
            }
            : null,
    };
});
