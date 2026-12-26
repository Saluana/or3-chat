/**
 * Admin Authentication Route Middleware
 *
 * This middleware runs on admin pages to check authentication before rendering.
 * It provides a clean UX by redirecting to login before the page even mounts.
 *
 * This is Layer 1 of the auth protection (client/universal).
 * Layer 2 is the server middleware that protects APIs.
 */
import {
    defineNuxtRouteMiddleware,
    navigateTo,
    useNuxtData,
    createError,
} from '#app';

type AdminSessionKind = 'super_admin' | 'workspace_admin';
type AdminSession = { authenticated: boolean; kind: AdminSessionKind };

type FetchLikeError = {
    statusCode?: number;
    status?: number;
    response?: {
        status?: number;
    };
};

function getStatus(error: unknown): number | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    const e = error as FetchLikeError;
    return e.statusCode ?? e.status ?? e.response?.status;
}

function isWorkspaceScopedPath(path: string): boolean {
    return (
        path === '/admin' ||
        path === '/admin/' ||
        path === '/admin/plugins' ||
        path.startsWith('/admin/plugins/') ||
        path === '/admin/workspace' ||
        path.startsWith('/admin/workspace/')
    );
}

function resolveAdminLanding(kind: AdminSessionKind): string {
    return kind === 'super_admin' ? '/admin' : '/admin/plugins';
}

export default defineNuxtRouteMiddleware(async (to) => {
    // Consume the SSR proof once. A missing route, changed identity or
    // subsequent navigation always requires a fresh credentialed request.
    const route = typeof to.fullPath === 'string' ? to.fullPath.split('#')[0] : undefined;
    const proof = route
        ? useNuxtData<{ route: string; session: AdminSession; kind: AdminSessionKind }>('admin:auth:validated-route').data
        : undefined;
    const validated = proof?.value;
    if (proof) proof.value = undefined;
    // Skip for login page
    if (to.path === '/admin/login' || to.path.startsWith('/admin/login/')) {
        return;
    }

    try {
        const session = useNuxtData<AdminSession>('admin:auth:session').data;
        const cached = session.value;
        const app = import.meta.client && validated ? useNuxtApp() : null;
        const hydration = app?.isHydrating && app.payload.serverRendered &&
            validated && validated.route === route && cached?.authenticated === true &&
            validated.session === cached && validated.kind === cached.kind &&
            ['super_admin', 'workspace_admin'].includes(cached.kind);
        const data = hydration ? cached : await useRequestFetch()<AdminSession>('/api/admin/auth/session', {
            credentials: 'include',
            cache: 'no-store',
            retry: 0,
            timeout: 3000,
            headers: {
                Accept: 'application/json',
            },
        });
        session.value = data;
        if (import.meta.server && proof && route && data.authenticated) {
            proof.value = { route, session: data, kind: data.kind };
        }

        if (data.authenticated && data.kind === 'super_admin') {
            return;
        }

        if (data.authenticated && data.kind === 'workspace_admin') {
            if (isWorkspaceScopedPath(to.path)) {
                if (to.path === '/admin' || to.path === '/admin/') {
                    return navigateTo(resolveAdminLanding(data.kind));
                }
                return;
            }

            return navigateTo(resolveAdminLanding(data.kind));
        }

        useNuxtData('admin:auth:session').data.value = undefined;
        return navigateTo('/admin/login');
    } catch (error: unknown) {
        const status = getStatus(error);

        if (status === 404) {
            useNuxtData('admin:auth:session').data.value = undefined;
            if (import.meta.dev) {
                console.log(
                    '[admin-auth middleware] Admin session route unavailable (404), redirecting to login'
                );
            }
            return navigateTo('/admin/login');
        }

        if (status === 401 || status === 403) {
            useNuxtData('admin:auth:session').data.value = undefined;
            if (import.meta.dev) {
                console.log(
                    '[admin-auth middleware] Not authenticated, redirecting to login'
                );
            }
            return navigateTo('/admin/login');
        }

        // Maintenance or a transport outage does not invalidate authentication.
        // Do not render protected content from cached identity or redirect to login.
        throw createError({
            statusCode: 503,
            statusMessage: 'Admin session temporarily unavailable. Please retry shortly.',
        });
    }
});
