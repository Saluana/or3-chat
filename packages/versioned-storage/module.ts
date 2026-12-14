import { addServerPlugin, createResolver, defineNuxtModule } from '@nuxt/kit';

/** Included after both provider modules in the SQLite and S3 server profile. */
export default defineNuxtModule({
    meta: { name: '@or3/versioned-storage' },
    setup() {
        addServerPlugin(createResolver(import.meta.url).resolve('runtime/server/plugin'));
    },
});
