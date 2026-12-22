/**
 * Build-Time CSS Generator for Theme System
 *
 * Generates static CSS files from theme cssSelectors definitions.
 * This allows zero-runtime-overhead styling for third-party components.
 */

import { writeFile, mkdir, readFile, rm } from 'fs/promises';
import { themeSelectorBranches } from '../app/theme/_shared/css-safety';
import { join } from 'path';
import type { ThemeDefinition } from '../app/theme/_shared/types';
import {
    discoverThemeSourceFiles,
    importThemeSourceModule,
} from './theme-discovery';

/**
 * Convert camelCase to kebab-case for CSS properties
 */
function toKebabCase(str: string): string {
    return str.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/**
 * Generate CSS from theme cssSelectors
 */
type SelectorTheme = Pick<ThemeDefinition, 'name' | 'cssSelectors'>;

export function buildThemeCSS(theme: SelectorTheme): string {
    const blocks: string[] = [];

    if (!theme.cssSelectors) {
        return '';
    }

    for (const [selector, config] of Object.entries(theme.cssSelectors)) {
        // Only generate CSS for style properties
        if (config.style && Object.keys(config.style).length > 0) {
            const declarations = Object.entries(config.style)
                .map(([prop, value]) => `  ${toKebabCase(prop)}: ${value};`)
                .join('\n');

            // Older theme packages target per-message controls by static ID.
            const branches = themeSelectorBranches(selector
                .replace(/^#btn-reasoning-toggle(?=:|$)/, '.reasoning-toggle')
                .replace(/^#btn-collapse-attachments(?=:|$)/, '.btn-collapse-attachments'));
            if (!branches) throw new Error(`Unsafe CSS selector: ${selector}`);
            const scopedSelector = branches
                .map((branch) => `[data-theme="${theme.name}"] ${branch}`)
                .join(',\n');
            blocks.push(`${scopedSelector} {\n${declarations}\n}`);
        }
    }

    return blocks.join('\n\n');
}

export const defaultThemeCssDir = join(process.cwd(), '.nuxt', 'theme-css');

/**
 * Build and write theme CSS files
 */
export async function buildThemeCSSFiles(
    themes: SelectorTheme[],
    outputDir = defaultThemeCssDir
) {
    const styles = themes.map((theme) => {
        if (!/^[a-z][a-z0-9-]*$/.test(theme.name)) {
            throw new Error(`Invalid theme name: ${theme.name}`);
        }
        return { name: theme.name, css: buildThemeCSS(theme) };
    });
    await mkdir(outputDir, { recursive: true });
    const manifest = join(outputDir, '.or3-theme-css-manifest.json');
    const previous: unknown = JSON.parse(await readFile(manifest, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '[]';
        throw error;
    }));
    if (!Array.isArray(previous)) throw new Error('Invalid theme CSS ownership manifest');
    const results: { theme: string; file: string; size: number }[] = [];

    for (const { name, css } of styles) {
        if (css) {
            const filename = `${name}.css`;
            const filepath = join(outputDir, filename);

            await writeFile(filepath, css, 'utf-8');

            results.push({
                theme: name,
                file: filename,
                size: css.length,
            });

            console.log(`✓ Generated ${filename} (${css.length} bytes)`);
        } else {
            console.log(`⊘ Skipped ${name} (no CSS selectors)`);
        }
    }
    const expected = new Set(results.map(({ file }) => file));
    for (const file of previous) {
        if (typeof file === 'string' && /^[a-z][a-z0-9-]*\.css$/.test(file) && !expected.has(file)) {
            await rm(join(outputDir, file), { force: true });
        }
    }
    await writeFile(manifest, JSON.stringify([...expected]), 'utf8');
    return results;
}

export async function discoverThemes(
    themesDir = join(process.cwd(), 'app', 'theme')
): Promise<ThemeDefinition[]> {
    const themes: ThemeDefinition[] = [];

    for (const themePath of await discoverThemeSourceFiles(themesDir)) {
        try {
            const module = await importThemeSourceModule<{
                default?: ThemeDefinition;
            }>(themePath);
            if (module?.default) {
                themes.push(module.default as ThemeDefinition);
            } else {
                throw new Error('Theme module has no default export');
            }
        } catch (error) {
            throw new Error(
                `Failed to load theme definition at ${themePath}`,
                { cause: error }
            );
        }
    }

    return themes;
}

// CLI execution
if (import.meta.main) {
    console.log('Building theme CSS files...\n');

    const themes = await discoverThemes();

    const results = await buildThemeCSSFiles(themes, process.argv[2]);
    console.log(`\n✓ Built ${results.length} theme CSS file(s)`);
}
