import { useRuntimeConfig } from '#imports';
import { defineNitroPlugin } from 'nitropack/runtime/plugin';
import { prepareVersionedStorage } from '../../../../server/utils/storage/versioned-runtime';

// Nitro starts plugins synchronously, even those returning promises. Finish the
// recovery checks before plugin timers or requests can reach a restored DB.
const install = import.meta.prerender ? null : await prepareVersionedStorage(useRuntimeConfig());

export default defineNitroPlugin(app => {
    if (install) app.hooks.hook('close', install());
});
