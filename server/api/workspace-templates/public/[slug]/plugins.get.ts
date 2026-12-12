import { defineEventHandler, getRouterParam } from 'h3';
import type { TemplatePluginList } from '~~/shared/shop/view';
import { templateSlug } from '~~/shared/workspace-templates/schema';
import { templateTerms } from '../../../../shop/templates';
import { requireTemplateHost } from '../../../../workspace-templates/access';
import { eligibleTemplatePlugins } from '../../../../workspace-templates/inventory';
import { parseRecord, published, unavailable, type Snapshot } from '../../../../workspace-templates/store';

/** "What you'll need": current terms for a published template. Says nothing about the visitor. */
export default defineEventHandler(async (event): Promise<TemplatePluginList> => {
    requireTemplateHost(event);
    const slug = templateSlug.safeParse(getRouterParam(event, 'slug'));
    if (!slug.success) unavailable();
    const snapshot = parseRecord<Snapshot>((await published(event, slug.data, 'setup')).value);
    if (!snapshot) unavailable();
    const { plugins, optionalPlugins = [], pluginDescriptions = {} } = snapshot.setup;
    const current = await eligibleTemplatePlugins(plugins);
    const { terms, offers } = await templateTerms(event, plugins, new Set(current.map(({ id }) => id)));
    return {
        terms,
        items: plugins.map((id) => {
            const plugin = current.find((entry) => entry.id === id);
            return {
                name: snapshot.pluginNames?.[id] ?? plugin?.label ?? id,
                description: pluginDescriptions[id] || plugin?.description || '',
                optional: optionalPlugins.includes(id),
                ...offers.get(id)!.label,
            };
        }),
    };
});
