// Nitro bundles this entry only for the Mac server. Keep listener ownership
// with the launcher, which reserves the port before it opens any database.
import '#nitro-internal-pollyfills';
import { toNodeListener } from 'h3';
import { useNitroApp } from 'nitropack/runtime';

const app = useNitroApp();
export const listener = toNodeListener(app.h3App);
export const close = () => app.hooks.callHook('close');
export { serveWorkspace } from '../server/remote-workspace/host.ts';
export { configureRemoteAdmin } from '../server/admin/remote-registration.ts';
