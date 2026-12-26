/**
 * Build-time discovery of the icons that source themes ship or reference.
 *
 * Theme icon tokens are resolved at runtime, so Nuxt Icon's source scan cannot
 * see them. Static and offline builds therefore need every theme's glyphs
 * registered up front. A theme directory contributes them by convention:
 *
 * - `app/theme/<name>/icon-collection.ts` default-exports a custom Iconify
 *   collection (`{ prefix, icons, width?, height? }`). It is registered with
 *   Nuxt Icon and bundled for the client.
 * - `app/theme/<name>/icons.config.ts` default-exports the theme's token map
 *   (`token -> icon name`). Names from public collections are added to the
 *   client bundle; names from custom collections are already bundled.
 *
 * Adding a theme no longer requires editing `nuxt.config.ts`. Discovery runs
 * when the Nuxt config is evaluated, so a new theme's icons are picked up on
 * the next dev-server start (the icon API serves them in the meantime).
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { flattenThemeIcons } from '../../app/theme/_shared/icon-map';
import { optimize } from 'svgo';

/** Structural subset of Iconify's `IconifyJSON` that Nuxt Icon accepts. */
export interface ThemeIconCollection {
    prefix: string;
    icons: Record<string, { body: string; width?: number; height?: number }>;
    width?: number;
    height?: number;
}

export interface ThemeIconSources {
    /** Custom collections shipped by themes, in theme-directory order. */
    collections: ThemeIconCollection[];
    /** Raw icon names referenced by theme token maps. */
    tokenIcons: string[];
    /** Per-theme minimal Iconify collections (custom + public tokens) for lazy client loading. */
    collectionsByThemeDir: Record<string, ThemeIconCollection[]>;
}

const require = createRequire(import.meta.url);
type PublicIconifyCollection = {
    width?: number;
    height?: number;
    icons?: Record<string, { body: string; width?: number; height?: number }>;
    aliases?: Record<string, { parent: string; width?: number; height?: number }>;
};
const publicCollectionCache = new Map<string, PublicIconifyCollection | null>();

function loadPublicIconifyCollection(prefix: string): PublicIconifyCollection | null {
    if (publicCollectionCache.has(prefix)) return publicCollectionCache.get(prefix) ?? null;
    try {
        const json = require(`@iconify-json/${prefix}/icons.json`) as PublicIconifyCollection;
        publicCollectionCache.set(prefix, json);
        return json;
    } catch {
        publicCollectionCache.set(prefix, null);
        return null;
    }
}

export function optimizeIconCollection(collection: ThemeIconCollection): ThemeIconCollection {
    const icons: ThemeIconCollection['icons'] = {};
    for (const [name, icon] of Object.entries(collection.icons)) {
        let body = icon.body;
        try {
            const svg = optimize(`<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`, { multipass: true }).data;
            const wrapper = '<svg xmlns="http://www.w3.org/2000/svg">';
            if (svg.startsWith(wrapper) && svg.endsWith('</svg>')) {
                body = svg.slice(wrapper.length, -6);
            }
        } catch {
            // Keep original SVG body if optimization fails.
        }
        icons[name] = { ...icon, body };
    }
    return { ...collection, icons };
}

export const THEME_ICON_COLLECTION_FILE = 'icon-collection.ts';
export const THEME_ICON_MAP_FILE = 'icons.config.ts';

/** Lists source theme directories the same way the theme compiler does. */
function themeDirectories(themeRoot: string): string[] {
    if (!existsSync(themeRoot)) return [];
    return readdirSync(themeRoot, { withFileTypes: true })
        .filter((entry) => {
            if (/^[_.]/.test(entry.name)) return false;
            if (!entry.isSymbolicLink()) return entry.isDirectory();
            try {
                return statSync(join(themeRoot, entry.name)).isDirectory();
            } catch {
                return false;
            }
        })
        .map((entry) => entry.name)
        .sort();
}

async function importDefault<T>(file: string): Promise<T> {
    const module = (await import(file)) as { default?: T };
    return (module.default ?? module) as T;
}

function isCollection(value: unknown): value is ThemeIconCollection {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as ThemeIconCollection).prefix === 'string' &&
        typeof (value as ThemeIconCollection).icons === 'object'
    );
}

export async function loadThemeIconSources(themeRoot: string): Promise<ThemeIconSources> {
    const collections: ThemeIconCollection[] = [];
    const tokenIcons: string[] = [];
    const collectionsByThemeDir: Record<string, ThemeIconCollection[]> = {};

    for (const dir of themeDirectories(themeRoot)) {
        const perTheme: ThemeIconCollection[] = [];
        let customPrefix: string | null = null;
        const collectionFile = join(themeRoot, dir, THEME_ICON_COLLECTION_FILE);
        if (existsSync(collectionFile)) {
            const collection = await importDefault<unknown>(collectionFile);
            if (!isCollection(collection)) {
                throw new TypeError(
                    `[theme-icons] ${dir}/${THEME_ICON_COLLECTION_FILE} must default-export { prefix, icons }.`
                );
            }
            collections.push(collection);
            perTheme.push(optimizeIconCollection(collection));
            customPrefix = collection.prefix;
        }

        const mapFile = join(themeRoot, dir, THEME_ICON_MAP_FILE);
        if (existsSync(mapFile)) {
            const map = await importDefault<Record<string, unknown>>(mapFile);
            const publicByPrefix = new Map<string, Set<string>>();
            for (const icon of Object.values(flattenThemeIcons(map))) {
                tokenIcons.push(icon);
                const normalized = toIconName(icon);
                const colon = normalized.indexOf(':');
                if (colon <= 0) continue;
                const prefix = normalized.slice(0, colon);
                const name = normalized.slice(colon + 1);
                if (prefix === customPrefix || prefix === 'or3-material') continue;
                let set = publicByPrefix.get(prefix);
                if (!set) {
                    set = new Set();
                    publicByPrefix.set(prefix, set);
                }
                set.add(name);
            }
            for (const [prefix, names] of publicByPrefix) {
                const source = loadPublicIconifyCollection(prefix);
                if (!source?.icons) continue;
                const subset: ThemeIconCollection['icons'] = {};
                for (const name of names) {
                    const direct = source.icons[name];
                    if (direct) {
                        subset[name] = direct;
                        continue;
                    }
                    const alias = source.aliases?.[name];
                    if (alias && source.icons[alias.parent]) {
                        subset[name] = { ...source.icons[alias.parent], ...alias, body: source.icons[alias.parent]!.body };
                    }
                }
                if (Object.keys(subset).length > 0) {
                    perTheme.push(optimizeIconCollection({
                        prefix,
                        width: source.width,
                        height: source.height,
                        icons: subset,
                    }));
                }
            }
        }

        if (perTheme.length > 0) {
            collectionsByThemeDir[dir] = perTheme;
        }
    }

    return { collections, tokenIcons, collectionsByThemeDir };
}

/** Converts `i-prefix-name` class-style names to Nuxt Icon's `prefix:name`. */
export function toIconName(icon: string): string {
    return icon.startsWith('i-') ? icon.slice(2).replace(/^([^:-]+)-/, '$1:') : icon;
}

/**
 * The client-bundle list: unique names, normalized, excluding custom
 * collections (Nuxt Icon bundles those whole via `includeCustomCollections`).
 */
export function clientBundleIconNames(
    icons: readonly unknown[],
    customCollections: readonly ThemeIconCollection[]
): string[] {
    const customPrefixes = customCollections.map((collection) => `${collection.prefix}:`);
    return [
        ...new Set(
            icons
                .filter((icon): icon is string => typeof icon === 'string')
                .map(toIconName)
                .filter((icon) => !customPrefixes.some((prefix) => icon.startsWith(prefix)))
        ),
    ];
}
