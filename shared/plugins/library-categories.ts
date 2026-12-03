import {
    PLUGIN_LIBRARY_CATEGORIES,
    type PluginLibraryCategory,
} from '../../packages/plugin-sdk/src/manifest';

export { PLUGIN_LIBRARY_CATEGORIES, type PluginLibraryCategory };

export const PLUGIN_LIBRARY_CATEGORY_INPUTS = [...PLUGIN_LIBRARY_CATEGORIES, 'text', 'developer'] as const;

export const PLUGIN_LIBRARY_CATEGORY_LABELS = {
    research: 'Research',
    writing: 'Writing',
    'developer-tools': 'Developer Tools',
    automation: 'Automation',
    data: 'Data',
    design: 'Design',
    utilities: 'Utilities',
    business: 'Business',
    social: 'Social',
    images: 'Images',
    pdf: 'PDF',
    other: 'Other',
} satisfies Record<PluginLibraryCategory, string>;

export function normalizePluginLibraryCategory(value: string | null | undefined): PluginLibraryCategory | undefined {
    if (value === 'text') return 'writing';
    if (value === 'developer') return 'developer-tools';
    return PLUGIN_LIBRARY_CATEGORIES.find((category) => category === value);
}
