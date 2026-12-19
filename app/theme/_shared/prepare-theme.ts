import type { CompiledTheme } from './types';
import { compileThemeDefinition } from './compile-theme';
import {
    loadThemeAppConfig,
    updateManifestEntry,
    type ThemeManifestEntry,
} from './theme-manifest';

export interface PreparedThemeEntry {
    compiledTheme: CompiledTheme;
    appConfig: Record<string, unknown> | null;
}

/** Shared client/server theme module preparation with no DOM side effects. */
export async function prepareThemeEntry(
    manifestEntry: ThemeManifestEntry
): Promise<PreparedThemeEntry> {
    const [themeModule, iconModule, appConfig] = await Promise.all([
        manifestEntry.loader() as Promise<Partial<Awaited<ReturnType<ThemeManifestEntry['loader']>>> | null | undefined>,
        manifestEntry.iconsLoader
            ? manifestEntry.iconsLoader().catch((error) => {
                  if (import.meta.dev) {
                      console.warn(
                          `[theme] Failed to load icons for theme "${manifestEntry.name}":`,
                          error
                      );
                  }
                  return null;
              }) as Promise<Partial<Awaited<ReturnType<NonNullable<ThemeManifestEntry['iconsLoader']>>>> | null | undefined>
            : Promise.resolve(null),
        loadThemeAppConfig(manifestEntry),
    ]);
    const definition = themeModule?.default;
    if (!definition) {
        throw new Error(`Theme "${manifestEntry.name}" has no default export.`);
    }

    updateManifestEntry(manifestEntry, definition);
    const icons = definition.icons ?? iconModule?.default;
    // The production stylesheet already includes the compiler's selectors.
    // Dev keeps the two independent for HMR.
    const bundled = !import.meta.dev && manifestEntry.name === manifestEntry.dirName &&
        manifestEntry.stylesheets.some(path => path === './styles.css' ||
            path === 'styles.css' || path === `~/theme/${manifestEntry.dirName}/styles.css`);

    return {
        compiledTheme: compileThemeDefinition(definition, {
            isDefault: manifestEntry.isDefault,
            stylesheets: manifestEntry.stylesheets,
            hasStyleSelectors: manifestEntry.hasCssSelectorStyles && !bundled,
            icons,
        }),
        appConfig: appConfig ?? null,
    };
}
