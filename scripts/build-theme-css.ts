/**
 * Build-Time CSS Generator for Theme System
 *
 * Generates static CSS files from theme cssSelectors definitions.
 * This allows zero-runtime-overhead styling for third-party components.
 */

import { writeFile, mkdir, readdir, rm } from 'fs/promises';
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

function splitSelectorList(selector: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quote = '';
    let start = 0;
    for (let index = 0; index < selector.length; index++) {
        const char = selector[index]!;
        if (quote) {
            if (char === quote && selector[index - 1] !== '\\') quote = '';
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '(' || char === '[') {
            depth++;
        } else if (char === ')' || char === ']') {
            depth--;
        } else if (char === ',' && depth === 0) {
            parts.push(selector.slice(start, index).trim());
            start = index + 1;
        }
    }
    parts.push(selector.slice(start).trim());
    return parts.filter(Boolean);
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
            const scopedSelector = splitSelectorList(selector
                .replace(/^#btn-reasoning-toggle(?=:|$)/, '.reasoning-toggle')
                .replace(/^#btn-collapse-attachments(?=:|$)/, '.btn-collapse-attachments'))
                .map((branch) => `[data-theme="${theme.name}"] ${branch}`)
                .join(',\n');
            blocks.push(`${scopedSelector} {\n${declarations}\n}`);
        }
    }

    return blocks.join('\n\n');
}

/**
 * Build and write theme CSS files
 */
export async function buildThemeCSSFiles(
    themes: SelectorTheme[],
    outputDir: string
) {
    const styles = themes.map((theme) => {
        if (!/^[a-z][a-z0-9-]*$/.test(theme.name)) {
            throw new Error(`Invalid theme name: ${theme.name}`);
        }
        return { name: theme.name, css: buildThemeCSS(theme) };
    });
    await mkdir(outputDir, { recursive: true });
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
    for (const entry of await readdir(outputDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.css') && !expected.has(entry.name)) {
            await rm(join(outputDir, entry.name));
        }
    }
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

    if (themes.length === 0) {
        console.log('⊘ No themes found. Nothing to build.');
    } else {
        const outputDir = process.argv[2] ?? join(process.cwd(), 'public', 'themes');

        const results = await buildThemeCSSFiles(themes, outputDir);

        console.log(`\n✓ Built ${results.length} theme CSS file(s)`);
    }
}
