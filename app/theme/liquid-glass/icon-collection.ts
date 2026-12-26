import hugeicons from '@iconify-json/hugeicons/icons.json';
import icons from './icons.config';

// Hugeicons stroke-rounded (MIT): https://hugeicons.com
// Build only Liquid Glass's icons, under their own prefix, so Nuxt Icon can bundle
// the same SVG data for SSR and static builds without shipping the whole set.
const sourceIcons: Record<string, { body: string; width?: number; height?: number }> =
    hugeicons.icons;
const prefix = 'glass';
const names = new Set(
    Object.values(icons)
        .filter((name) => name.startsWith(`${prefix}:`))
        .map((name) => name.slice(prefix.length + 1))
);

export default {
    prefix,
    width: hugeicons.width,
    height: hugeicons.height,
    icons: Object.fromEntries(
        [...names].map((name) => {
            const icon = sourceIcons[name];
            if (!icon) throw new Error(`Unknown Liquid Glass Hugeicons icon: ${name}`);
            return [name, icon];
        })
    ),
};
