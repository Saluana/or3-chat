/**
 * Ways a Lucide icon can still reach the screen, or an icon can go missing:
 * 1. Source names a Lucide icon that the table does not map.
 * 2. A theme (or the defaults) resolves a token back to Lucide.
 * 3. A token points at a glyph its icon collection does not have.
 * 4. Only one spelling (`i-lucide-x`, `i-lucide:x`, `lucide:x`) is translated.
 * 5. A theme keeps the previous theme's icons.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveName } from '@nuxt/icon/runtime/components/resolve-name.js';
import { DEFAULT_ICONS } from '../../../config/icon-tokens';
import blankCollection from '../../blank/icon-collection';
import blank from '../../blank/icons.config';
import carbon from '../../carbon/icons.config';
import cyberpunk from '../../cyberpunk/icons.config';
import materialCollection from '../../material/icon-collection';
import material from '../../material/icons.config';
import sharedCollection from '../material-icon-collection';
import { IconRegistry, type IconMap } from '../icon-registry';
import { lucideAliases } from '../lucide-aliases';

const ROOT = resolve(import.meta.dirname, '../../../..');
const themes: Record<string, IconMap> = { blank, carbon, cyberpunk, material };
const registry = new IconRegistry();
for (const [name, icons] of Object.entries(themes)) registry.registerTheme(name, icons);

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            return /^(node_modules|dist|__tests__|examples)$/.test(entry.name) ? [] : sourceFiles(path);
        }
        return /\.(vue|ts)$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name) ? [path] : [];
    });
}

describe('Lucide icon aliases', () => {
    it('maps every Lucide icon the app names', () => {
        const aliases = lucideAliases(registry, 'carbon');
        const unmapped = new Set<string>();
        for (const dir of ['app', 'shared', 'packages']) {
            for (const file of sourceFiles(join(ROOT, dir))) {
                for (const [, name] of readFileSync(file, 'utf8').matchAll(/['"](?:i-)?lucide[:-]([a-z][a-z0-9-]*)['"]/g)) {
                    if (!aliases[`lucide:${name}`]) unmapped.add(`${name} (${file.slice(ROOT.length + 1)})`);
                }
            }
        }
        expect([...unmapped]).toEqual([]);
    });

    it.each(['default', ...Object.keys(themes)])('%s resolves every token to a real, non-Lucide glyph', (theme) => {
        const custom = [blankCollection, materialCollection, sharedCollection];
        const cache = new Map<string, Record<string, unknown>>();
        const glyphs = (prefix: string) => {
            if (!cache.has(prefix)) {
                const own = custom.find((collection) => collection.prefix === prefix);
                const json = own ?? JSON.parse(readFileSync(join(ROOT, `node_modules/@iconify-json/${prefix}/icons.json`), 'utf8'));
                cache.set(prefix, { ...json.icons, ...json.aliases });
            }
            return cache.get(prefix)!;
        };
        const broken = Object.entries({ ...DEFAULT_ICONS, ...themes[theme] }).filter(([, icon]) => {
            const [prefix, name] = icon.split(':');
            return icon.includes('lucide') || !name || !glyphs(prefix!)[name];
        });
        expect(broken).toEqual([]);
    });

    it.each(['i-lucide-trash-2', 'i-lucide:trash-2', 'lucide:trash-2', 'lucide-trash-2'])('translates %s per theme', (name) => {
        const render = (theme: string) =>
            resolveName(name, { cssSelectorPrefix: 'i-', collections: ['lucide'], aliases: lucideAliases(registry, theme) });
        expect(render('carbon')).toBe(carbon['ui.trash']);
        expect(render('blank')).toBe(blank['ui.trash']);
        expect(render('retro')).toBe(DEFAULT_ICONS['ui.trash']);
    });
});
