import { addTemplate, addVitePlugin, defineNuxtModule } from '@nuxt/kit';
import { resolve } from 'node:path';
import materialIcons from '../app/theme/_shared/material-icon-collection';
import { loadThemeIconSources, optimizeIconCollection } from '../shared/config/theme-icon-sources';
import { themeCompilerPlugin } from '../plugins/vite-theme-compiler';
import { themeStylesheetSyncPlugin } from '../plugins/vite-theme-stylesheet-sync';

export default defineNuxtModule({
    meta: { name: 'or3-theme-assets' },
    async setup(_options, nuxt) {
        const cssOutputDir = resolve(nuxt.options.buildDir, 'theme-css');
        const themeRoot = resolve(nuxt.options.srcDir, 'theme');
        nuxt.options.nitro.publicAssets ??= [];
        nuxt.options.nitro.publicAssets.unshift({
            dir: nuxt.options.dev
                ? cssOutputDir
                : resolve(nuxt.options.buildDir, 'dist/client/themes'),
            baseURL: '/themes',
            fallthrough: true,
            maxAge: nuxt.options.dev ? 0 : 31536000,
        });
        addVitePlugin(themeCompilerPlugin({ cssOutputDir }));
        addVitePlugin(themeStylesheetSyncPlugin({
            themeRoot,
            buildDir: nuxt.options.buildDir,
            buildAssetsDir: nuxt.options.app.buildAssetsDir,
        }));

        // Emit per-theme client icon bundles so inactive themes' SVG sets
        // stay out of the eager startup bundle while remaining local/offline.
        const sources = await loadThemeIconSources(themeRoot);
        const sharedIcons = optimizeIconCollection(materialIcons);
        addTemplate({
            filename: 'or3/theme-icons/shared.mjs',
            write: true,
            getContents: () => `export default JSON.parse(${JSON.stringify(JSON.stringify(sharedIcons))});\n`,
        });
        const dirs = Object.keys(sources.collectionsByThemeDir).sort();
        for (const dir of dirs) {
            const collections = sources.collectionsByThemeDir[dir] ?? [];
            addTemplate({
                filename: `or3/theme-icons/${dir}.mjs`,
                write: true,
                getContents: () => `export default JSON.parse(${JSON.stringify(JSON.stringify(collections))});\n`,
            });
        }
        addTemplate({
            filename: 'or3/theme-icons/index.mjs',
            write: true,
            getContents: () => {
                const entries = dirs
                    .map((dir) => `  ${JSON.stringify(dir)}: () => import(${JSON.stringify(`./${dir}.mjs`)}),`)
                    .join('\n');
                return [
                    "export { default as sharedThemeIconCollection } from './shared.mjs';",
                    'export const themeIconBundleLoaders = {',
                    entries,
                    '};',
                    '',
                ].join('\n');
            },
        });
        addTemplate({
            filename: 'or3/theme-icons/index.d.ts',
            write: true,
            getContents: () => [
                "import type { IconifyJSON } from '@iconify/types';",
                'export declare const sharedThemeIconCollection: IconifyJSON;',
                'export declare const themeIconBundleLoaders: Record<string, () => Promise<{ default: IconifyJSON[] }>>;',
                '',
            ].join('\n'),
        });
    },
});
