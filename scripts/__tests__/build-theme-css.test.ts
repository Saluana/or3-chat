import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildThemeCSS, buildThemeCSSFiles, defaultThemeCssDir, discoverThemes } from '../build-theme-css';
import type { ThemeDefinition } from '../../app/theme/_shared/types';

describe('buildThemeCSS', () => {
    const temporaryDirectories: string[] = [];
    afterEach(async () => {
        await Promise.all(
            temporaryDirectories.splice(0).map((path) =>
                rm(path, { recursive: true, force: true })
            )
        );
    });
    it('keeps legacy chat selectors working for multiple mounted replies', () => {
        const css = buildThemeCSS({ name: 'retro', cssSelectors: {
            '#btn-reasoning-toggle:hover': { style: { color: 'blue' } },
            '#btn-collapse-attachments': { style: { color: 'red' } },
        } });
        expect(css).toContain('.reasoning-toggle:hover');
        expect(css).toContain('.btn-collapse-attachments');
    });

    it('scopes every branch of a comma-separated selector list', () => {
        const theme = {
            name: 'retro',
            colors: { primary: '#000', secondary: '#111', surface: '#fff' },
            cssSelectors: {
                '#one, #two:is(.active, .focused)': {
                    style: { backgroundColor: 'red' },
                },
            },
        } satisfies ThemeDefinition;

        const css = buildThemeCSS(theme);
        expect(css).toContain('[data-theme="retro"] #one,');
        expect(css).toContain(
            '[data-theme="retro"] #two:is(.active, .focused)'
        );
        expect(css).not.toMatch(/\n#two/);
    });

    it('defaults to the private Nuxt build directory', () => {
        expect(defaultThemeCssDir).toBe(join(process.cwd(), '.nuxt', 'theme-css'));
    });

    it('removes stale generated CSS while preserving current output', async () => {
        const outputDir = await mkdtemp(join(tmpdir(), 'or3-theme-css-'));
        temporaryDirectories.push(outputDir);
        await writeFile(join(outputDir, 'unrelated.css'), 'keep', 'utf8');
        const theme = {
            name: 'current-theme',
            colors: { primary: '#000', secondary: '#111', surface: '#fff' },
            cssSelectors: {
                '.current': { style: { color: 'red' } },
            },
        } satisfies ThemeDefinition;

        await buildThemeCSSFiles([{ ...theme, name: 'removed-theme' }], outputDir);
        await buildThemeCSSFiles([theme], outputDir);
        await expect(readFile(join(outputDir, 'unrelated.css'), 'utf8')).resolves.toBe('keep');
        await expect(readFile(join(outputDir, '.or3-theme-css-manifest.json'), 'utf8'))
            .resolves.toBe('["current-theme.css"]');
        await expect(readFile(join(outputDir, 'removed-theme.css'), 'utf8')).rejects.toThrow();
        await expect(readFile(join(outputDir, 'current-theme.css'), 'utf8')).resolves.toContain(
            '[data-theme="current-theme"] .current'
        );
    });

    it('fails discovery instead of deleting CSS when a theme cannot load', async () => {
        const themesDir = await mkdtemp(join(tmpdir(), 'or3-theme-load-failure-'));
        temporaryDirectories.push(themesDir);
        const brokenDir = join(themesDir, 'broken');
        await mkdir(brokenDir);
        await writeFile(
            join(brokenDir, 'theme.ts'),
            `import 'package-that-does-not-exist'; export default {};`,
            'utf8'
        );

        await expect(discoverThemes(themesDir)).rejects.toThrow(
            'Failed to load theme definition'
        );
    });

});
