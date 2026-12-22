// @vitest-environment node
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadThemeIconSources } from '../../../../shared/config/theme-icon-sources';
import { themeStylesheetSyncPlugin } from '../../../../plugins/vite-theme-stylesheet-sync';
import { prepareThemeEntry } from '../prepare-theme';
import type { ThemeManifestEntry } from '../theme-manifest';

function entry(name: string, dirName: string, stylesheets: string[]): ThemeManifestEntry {
    return {
        name, dirName, stylesheets, isDefault: false, hasCssSelectorStyles: true,
        loader: async () => ({ default: {
            name, stylesheets,
            colors: { primary: 'red', secondary: 'blue', surface: 'white' },
            cssSelectors: { '.test': { style: { color: 'red' } } },
        } }),
    };
}

it('discovers symlinked nested icons offline and prepares the same runtime tokens', async () => {
    const root = await mkdtemp(join(tmpdir(), 'or3-icons-'));
    try {
        const themeRoot = join(root, 'theme');
        await mkdir(themeRoot);
        const installed = join(root, 'installed');
        await mkdir(installed);
        await symlink(installed, join(themeRoot, 'sample'), 'dir');
        await symlink(join(root, 'missing'), join(themeRoot, 'broken'), 'dir');
        const icons = { shell: { 'new-pane': 'lucide:plus' }, 'shell.close': 'lucide:x' };
        const file = join(installed, 'icons.config.ts');
        await writeFile(file, `export default ${JSON.stringify(icons)};`);
        const sources = await loadThemeIconSources(themeRoot);
        const { compiledTheme } = await prepareThemeEntry({
            ...entry('sample', 'sample', []), iconsLoader: () => import(file),
        });
        expect(compiledTheme.icons).toEqual({ 'shell.new-pane': 'lucide:plus', 'shell.close': 'lucide:x' });
        expect(sources.tokenIcons).toEqual(Object.values(compiledTheme.icons!));
        expect(sources.collectionsByThemeDir.sample?.[0]?.icons).toHaveProperty('plus');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

it('merges only declared matching sheets and emits every runtime standalone request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'or3-css-sync-'));
    try {
        const entries = [
            entry('a', 'a', ['./styles.css']), entry('b', 'b', ['styles.css']),
            entry('c', 'c', ['~/theme/c/styles.css']), entry('d', 'different', ['./styles.css']),
            entry('e', 'e', ['other.css']), entry('f', 'f', []),
        ];
        await mkdir(join(root, '_shared'));
        await mkdir(join(root, 'theme-css'));
        await writeFile(join(root, '_shared/theme-manifest.generated.ts'),
            `export const GENERATED_THEME_METADATA = ${JSON.stringify(entries)};`);
        const plugin = themeStylesheetSyncPlugin({ themeRoot: root, buildDir: root });
        const context = { environment: { config: { consumer: 'client' } }, emitFile: vi.fn() };
        if (typeof plugin.transform !== 'function' || typeof plugin.generateBundle !== 'function') {
            throw new Error('Missing stylesheet hooks');
        }
        for (const item of entries) {
            await writeFile(join(root, 'theme-css', item.name + '.css'), '.compiled {}');
            const { compiledTheme } = await prepareThemeEntry(item);
            const standalone = ['d', 'e', 'f'].includes(item.name);
            expect(compiledTheme.hasStyleSelectors).toBe(standalone);
            const transformed = await Reflect.apply(plugin.transform, context,
                ['.authored {}', join(root, item.dirName, 'styles.css')]);
            expect(transformed?.code).toBe(standalone ? undefined : '.compiled {}\n.authored {}');
        }
        await Reflect.apply(plugin.generateBundle, context, [{}, {}]);
        expect(context.emitFile.mock.calls.map(([asset]) => asset.fileName))
            .toEqual(['themes/selectors/d.css', 'themes/selectors/e.css', 'themes/selectors/f.css']);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
