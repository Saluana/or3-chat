import { defineNitroPlugin } from 'nitropack/runtime';
import { useRuntimeConfig } from '#imports';
import { guardTenant } from '../remote-access/origin';

export default defineNitroPlugin(app => {
    if (import.meta.prerender) return;
    const config = useRuntimeConfig().public;
    const origin = String(config.remoteAccessOrigin ?? '');
    const workspaceOrigin = String(config.remoteWorkspaceOrigin ?? '');
    // The hosted billing origin is independent of both workspace switches.
    const main = config.hostedBillingEnabled === true ? new URL(process.env.OR3_BILLING_BASE_URL ?? '').host : '';
    if (!origin && !main) return;
    // Nitro swallows errors from request hooks. Enforce this before route rules and auth.
    app.h3App.stack.unshift({ route: '/', handler: guardTenant(origin, origin ? workspaceOrigin : '', main) });
});
