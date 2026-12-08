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
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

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
}

export const THEME_ICON_COLLECTION_FILE = 'icon-collection.ts';
export const THEME_ICON_MAP_FILE = 'icons.config.ts';

/** Lists source theme directories the same way the theme compiler does. */
function themeDirectories(themeRoot: string): string[] {
    if (!existsSync(themeRoot)) return [];
    return readdirSync(themeRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !/^[_.]/.test(entry.name))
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

    for (const dir of themeDirectories(themeRoot)) {
        const collectionFile = join(themeRoot, dir, THEME_ICON_COLLECTION_FILE);
        if (existsSync(collectionFile)) {
            const collection = await importDefault<unknown>(collectionFile);
            if (!isCollection(collection)) {
                throw new TypeError(
                    `[theme-icons] ${dir}/${THEME_ICON_COLLECTION_FILE} must default-export { prefix, icons }.`
                );
            }
            collections.push(collection);
        }

        const mapFile = join(themeRoot, dir, THEME_ICON_MAP_FILE);
        if (existsSync(mapFile)) {
            const map = await importDefault<Record<string, unknown>>(mapFile);
            for (const icon of Object.values(map ?? {})) {
                if (typeof icon === 'string') tokenIcons.push(icon);
            }
        }
    }

    return { collections, tokenIcons };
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
