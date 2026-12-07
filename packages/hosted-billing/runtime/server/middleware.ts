import { createError, defineEventHandler, getRequestURL, setResponseHeader, type H3Event } from 'h3';
import { resolveSessionContext } from '~~/server/auth/session';
import { requiresHostedAccess } from './access';
import { requireCloudAccess } from '~~/server/cloud/access';
import { useAccountQuota, useBillingService } from './runtime';
import { ensureTrial } from './trial';
import { PluginPackageRouteCatalog } from '~~/server/admin/plugins/package-route-catalog';
import { offerFor } from '~~/server/shop/access';
import { ShopPluginIdSchema } from '~~/shared/shop/contracts';

// The host owns these paths even when a package tries to declare them.
const hostPluginNamespaces = new Set(['connections', 'isolation', 'library', 'marketplace', 'packages']);

async function declaredShopMutation(event: H3Event, path: string): Promise<boolean> {
    const match = /^\/api\/plugins\/([^/]+)\/(.+)$/.exec(path);
    if (!match) return false;
    const [, id, routePath] = match;
    if (!id || hostPluginNamespaces.has(id) || !ShopPluginIdSchema.safeParse(id).success) return false;
    const offer = await offerFor(event, id);
    if (!offer || offer === 'invalid') return false;
    const selected = await new PluginPackageRouteCatalog().readSelected(id);
    if (selected.status !== 'ready' || !selected.routes.some(
        (route) => route.method === event.method && route.path.replace(/^\/+|\/+$/g, '') === routePath,
    )) return false;
    event.context.or3ShopMutationPackage = { pluginId: id, packageDigest: selected.packageDigest };
    return true;
}

export default defineEventHandler(async event => {
    let path: string;
    try { path = decodeURIComponent(getRequestURL(event).pathname).replace(/\/+$/, ''); }
    catch { throw createError({ statusCode: 400, statusMessage: 'Invalid request path' }); }
    const recovery = (event.method === 'POST' && path === '/api/storage/presign-download') ||
        (event.method === 'GET' && path === '/api/workspaces/backup');
    if (!recovery && !requiresHostedAccess(event.method, path)) return;
    setResponseHeader(event, 'Cache-Control', 'no-store');
    const session = await resolveSessionContext(event);
    if (!session.authenticated || !session.user?.id) throw createError({ statusCode: 401, statusMessage: 'Sign in to use hosted services' });
    if (recovery) {
        // Keep explicit recovery available to the canonical owner. A membership
        // in someone else's workspace only includes hosted reads while it is paid.
        const workspaceId = session.workspace?.id;
        if (workspaceId && useAccountQuota().workspaceOwner(workspaceId) !== session.user.id) {
            await requireCloudAccess(event, session);
        }
        return;
    }
    if (path.startsWith('/api/sync/') || path === '/api/storage/presign-upload' ||
        path === '/api/storage/delete' || path === '/api/storage/chat-attachment-capability') {
        await requireCloudAccess(event, session);
        return;
    }
    ensureTrial(event, session, useBillingService().store);
    if (!useBillingService().store.status(session.user.id).allowed) {
        // The dispatcher checks the Shop entitlement and workspace permission before execution.
        if (await declaredShopMutation(event, path)) return;
        throw createError({ statusCode: 402, statusMessage: 'Cloud plan required', data: { code: 'cloud_plan_required', billingUrl: '/billing' } });
    }
    // This is an additional admission gate. Route-specific can(), origin checks,
    // validation and provider authorization still run normally.
});
