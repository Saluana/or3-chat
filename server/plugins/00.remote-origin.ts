import { defineNitroPlugin } from 'nitropack/runtime';
import { useRuntimeConfig } from '#imports';
import { guardTenant } from '../remote-access/origin';

export default defineNitroPlugin(app => {
    if (import.meta.prerender) return;
    const origin = String(useRuntimeConfig().public.remoteAccessOrigin ?? '');
    if (!origin) return;
    // Nitro swallows errors from request hooks. Enforce this before route rules and auth.
    app.h3App.stack.unshift({ route: '/', handler: guardTenant(origin) });
});
