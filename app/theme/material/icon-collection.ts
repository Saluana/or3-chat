import symbols from '@iconify-json/material-symbols/icons.json';
import icons from './icons.config';

// Material Symbols by Google, Apache 2.0:
// https://github.com/google/material-design-icons/blob/master/LICENSE
// Build only the Material theme's glyphs. A separate prefix keeps this subset
// out of other themes while Nuxt Icon bundles the SVG data for SSR and static
// builds (the full collection is several megabytes).
type IconData = { body: string; width?: number; height?: number };
type AliasData = { parent: string; width?: number; height?: number };

const sourceIcons: Record<string, IconData> = symbols.icons;
const sourceAliases: Record<string, AliasData> =
    (symbols as { aliases?: Record<string, AliasData> }).aliases ?? {};
const prefix = 'm3-symbols';
const names = new Set(
    Object.values(icons)
        .filter((name) => name.startsWith(`${prefix}:`))
        .map((name) => name.slice(prefix.length + 1))
);

function resolve(name: string): IconData {
    const icon = sourceIcons[name];
    if (icon) return icon;
    const alias = sourceAliases[name];
    if (alias) return { ...resolve(alias.parent), ...alias, body: resolve(alias.parent).body };
    throw new Error(`Unknown Material Symbols icon: ${name}`);
}

export default {
    prefix,
    width: symbols.width,
    height: symbols.height,
    icons: Object.fromEntries([...names].map((name) => [name, resolve(name)])),
};
