import {
    listDashboardPluginPages,
    useDashboardPlugins,
    type DashboardPlugin,
    type DashboardPluginPage,
} from '~/composables/dashboard/useDashboardPlugins';
import { getPluginGateDecision } from '~/utils/plugins/access-gate';
import {
    coreSourceMetadata,
    type PaletteCategoryId,
    type PaletteResource,
    type PaletteSearchSource,
} from '../types';

const SETTINGS_PLUGIN_IDS = new Set([
    'settings',
    'or3-settings',
    'core-settings',
    'core:settings',
]);

function isSettingsPlugin(plugin: DashboardPlugin): boolean {
    if (SETTINGS_PLUGIN_IDS.has(plugin.id)) return true;
    return (plugin.capabilities ?? []).includes('canAccessSettings');
}

/**
 * Dashboard + settings source. Observes the live dashboard registry on each load.
 */
export function createDashboardPaletteSource(): PaletteSearchSource {
    return {
        ...coreSourceMetadata('dashboard'),
        async load(context) {
            context.signal?.throwIfAborted();
            return collectDashboardResources();
        },
    };
}

export function collectDashboardResources(): PaletteResource[] {
    const plugins = useDashboardPlugins().value;
    const resources: PaletteResource[] = [];

    for (const plugin of plugins) {
        const ownerPluginId = plugin.pluginId ?? plugin.id;
        if (!getPluginGateDecision(ownerPluginId, plugin.access).allowed) continue;
        const categoryId = isSettingsPlugin(plugin) ? 'setting' : 'dashboard';
        resources.push(pluginToResource(plugin, categoryId));

        const pages = listDashboardPluginPages(plugin.id);
        for (const page of pages) {
            if (
                !getPluginGateDecision(ownerPluginId, page.access ?? plugin.access)
                    .allowed
            ) {
                continue;
            }
            resources.push(pageToResource(plugin, page, categoryId));
        }
    }
    return resources;
}

function pluginToResource(
    plugin: DashboardPlugin,
    categoryId: PaletteCategoryId
): PaletteResource {
    return {
        key: `dashboard:${plugin.id}`,
        sourceId: 'dashboard',
        categoryId,
        recordId: plugin.id,
        title: plugin.label,
        subtitle: plugin.description,
        content: [plugin.label, plugin.description, ...(plugin.capabilities ?? [])]
            .filter(Boolean)
            .join(' '),
        keywords: plugin.capabilities,
        icon: plugin.icon,
        image: plugin.image,
        updatedAt: 0,
        primaryAction: {
            id: `dashboard:open:${plugin.id}`,
            label: 'Open',
            target: { kind: 'dashboard', pluginId: plugin.id },
        },
        secondaryActions: [],
        metadata: {
            pluginId: plugin.id,
        },
    };
}

function pageToResource(
    plugin: DashboardPlugin,
    page: DashboardPluginPage,
    categoryId: PaletteCategoryId
): PaletteResource {
    return {
        key: `dashboard:${plugin.id}:${page.id}`,
        sourceId: 'dashboard',
        categoryId,
        recordId: `${plugin.id}/${page.id}`,
        title: page.title,
        subtitle: plugin.label,
        content: [page.title, page.description, plugin.label]
            .filter(Boolean)
            .join(' '),
        icon: page.icon ?? plugin.icon,
        image: page.image ?? plugin.image,
        updatedAt: 0,
        primaryAction: {
            id: `dashboard:open:${plugin.id}:${page.id}`,
            label: 'Open',
            target: {
                kind: 'dashboard',
                pluginId: plugin.id,
                pageId: page.id,
            },
        },
        secondaryActions: [],
        metadata: {
            pluginId: plugin.id,
            pageId: page.id,
        },
    };
}
