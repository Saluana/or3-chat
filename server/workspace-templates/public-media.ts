import type { PublicTemplatePage } from '../../shared/workspace-templates/schema';

export function mapTemplateMedia(page: PublicTemplatePage, url: (key: string, data: string) => string): PublicTemplatePage {
    const icon = (value: string | undefined, key: string) =>
        value?.startsWith('data:') ? url(key, value) : value;
    return {
        ...page,
        cover: page.cover && url('cover', page.cover),
        icon: icon(page.icon, 'icon'),
        sections: page.sections.map((section) => {
            const key = 'section-' + section.id;
            if (section.type === 'media') return { ...section, image: url(key, section.image) };
            if (section.type === 'gallery') return {
                ...section,
                items: section.items.map((item, i) => ({ ...item, image: url(key + '.' + i, item.image) })),
            };
            if (section.type === 'features') return {
                ...section,
                items: section.items.map((item, i) => ({ ...item, icon: icon(item.icon, key + '.' + i) })),
            };
            return section;
        }),
    };
}
