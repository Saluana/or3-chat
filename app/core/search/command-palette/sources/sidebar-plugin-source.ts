import { normalizePluginLibraryCategory, PLUGIN_LIBRARY_CATEGORY_LABELS } from '~~/shared/plugins/library-categories';
import { sidebarPluginPages } from '~/composables/sidebar/useActiveSidebarPage';
import {
    coreSourceMetadata,
    type PaletteResource,
    type PaletteSearchSource,
} from '../types';

export const SIDEBAR_PLUGIN_SOURCE_ID = 'sidebar-plugin';

export function createSidebarPluginPaletteSource(): PaletteSearchSource {
    const source = coreSourceMetadata('plugin', SIDEBAR_PLUGIN_SOURCE_ID);
    return {
        ...source,
        async load() {
            return sidebarPluginPages.value.map(
                (page): PaletteResource => {
                    const group = normalizePluginLibraryCategory(page.libraryCategory) ?? 'other';
                    return {
                        key: `${SIDEBAR_PLUGIN_SOURCE_ID}:${page.id}`,
                        sourceId: SIDEBAR_PLUGIN_SOURCE_ID,
                        categoryId: source.category.id,
                        recordId: page.id,
                        title: page.label,
                        subtitle: page.description,
                        keywords: [group, PLUGIN_LIBRARY_CATEGORY_LABELS[group]],
                        icon: page.icon,
                        image: page.image,
                        primaryAction: {
                            id: `${SIDEBAR_PLUGIN_SOURCE_ID}:open:${page.id}`,
                            label: 'Open plugin',
                            target: { kind: 'sidebar-plugin', pageId: page.id },
                        },
                    };
                }
            );
        },
    };
}
