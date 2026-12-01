import { addVitePlugin, defineNuxtModule } from '@nuxt/kit';
import { resolve } from 'node:path';
import { themeCompilerPlugin } from '../plugins/vite-theme-compiler';

export default defineNuxtModule({
    meta: { name: 'or3-theme-assets' },
    setup(_options, nuxt) {
        const cssOutputDir = resolve(nuxt.options.buildDir, 'theme-css');
        nuxt.options.nitro.publicAssets ??= [];
        nuxt.options.nitro.publicAssets.unshift({
            dir: cssOutputDir,
            baseURL: '/themes',
            fallthrough: true,
            maxAge: 0,
        });
        addVitePlugin(themeCompilerPlugin({ cssOutputDir }));
    },
});
