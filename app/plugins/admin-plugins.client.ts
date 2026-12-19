import { useRuntimeConfig } from '#imports';
import { loadAdminPlugins } from '~/composables/admin/useAdminPlugins';
import { discoverNonCorePlugins } from '~~/shared/plugins/safe-mode';

/** True when the app booted on an admin route, which reads the registry on mount. */
function bootedOnAdminRoute(baseURL: string | undefined): boolean {
    if (typeof window === 'undefined') return true;
    const base = (baseURL ?? '/').replace(/\/+$/, '');
    const path = window.location.pathname;
    const local = base && path.startsWith(base) ? path.slice(base.length) : path;
    return local === '/admin' || local.startsWith('/admin/');
}

export default defineNuxtPlugin(async () => {
    const config = useRuntimeConfig();
    if (!config.public.ssrAuthEnabled) return;
    const loading = discoverNonCorePlugins(config.public.admin, loadAdminPlugins);
    if (!loading) return;
    // Admin pages and widgets register reactively. Only an admin route reads
    // them during its first render, so only that boot waits for them.
    if (bootedOnAdminRoute(config.app?.baseURL)) {
        await loading;
        return;
    }
    void Promise.resolve(loading).catch(() => {});
});
