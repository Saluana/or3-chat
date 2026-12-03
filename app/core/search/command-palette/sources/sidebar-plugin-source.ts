import { sidebarPluginPages } from '~/composables/sidebar/useActiveSidebarPage';
import {
    CORE_PALETTE_CATEGORIES,
    type PaletteResource,
    type PaletteSearchSource,
} from '../types';

export const SIDEBAR_PLUGIN_SOURCE_ID = 'sidebar-plugin';
const category = CORE_PALETTE_CATEGORIES.find((entry) => entry.id === 'plugin')!;

export function createSidebarPluginPaletteSource(): PaletteSearchSource {
    return {
        id: SIDEBAR_PLUGIN_SOURCE_ID,
        label: category.label,
        category,
        order: category.order,
        async load() {
            return sidebarPluginPages.value.map(
                (page): PaletteResource => ({
                    key: `${SIDEBAR_PLUGIN_SOURCE_ID}:${page.id}`,
                    sourceId: SIDEBAR_PLUGIN_SOURCE_ID,
                    categoryId: category.id,
                    recordId: page.id,
                    title: page.label,
                    subtitle: page.description,
                    keywords: [page.libraryCategory ?? 'other'],
                    icon: page.icon,
                    image: page.image,
                    primaryAction: {
                        id: `${SIDEBAR_PLUGIN_SOURCE_ID}:open:${page.id}`,
                        label: 'Open plugin',
                        target: { kind: 'sidebar-plugin', pageId: page.id },
                    },
                })
            );
        },
    };
}
