import { useRuntimeConfig } from '#imports';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
// Keep this S3-only runtime outside Nitro's recursive server/utils auto-import scan.
import { prepareVersionedStorage } from './versioned-runtime';

// Nitro starts plugins synchronously, even those returning promises. Finish the
// recovery checks before plugin timers or requests can reach a restored DB.
const install = import.meta.prerender ? null : await prepareVersionedStorage(useRuntimeConfig());

export default defineNitroPlugin(app => {
    if (install) app.hooks.hook('close', install());
});
