import { defineEventHandler, getCookie, sendRedirect, setResponseHeader, getHeader, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import type { RemoteDirectory } from './directory';
import { getProxyRequestHost, getProxyRequestProtocol, normalizeProxyTrustConfig } from '../utils/net/request-identity';
import { remoteDirectory } from './runtime';
import { missing } from './directory';
import { workspaceSite } from '../../shared/remote-access/hosted';

function checkedHost(event: H3Event) {
    const proxy = normalizeProxyTrustConfig(useRuntimeConfig(event).security.proxy);
    const host = getProxyRequestHost(event, proxy);
    // The dedicated edge preserves Host and overwrites forwarded headers.
    if (!host || getHeader(event, 'host')?.toLowerCase() !== host ||
        getProxyRequestProtocol(event, proxy) !== 'https') throw missing();
    return host;
}

export function remoteHost(event: H3Event, directory: RemoteDirectory) {
    const host = checkedHost(event);
    if ('https://' + host === directory.cloudOrigin) return null;
    const target = directory.resolveHost(host, Date.now());
    if (!target || target.legacy) throw missing();
    return target;
}

const tenantApi = /^\/api\/remote-access\/(?:bootstrap|device(?:\/(?:admit|exchange|logout|start))?)$/;
const image = /\.(?:webp|png|svg|avif|gif|ico|jpe?g|woff2?)$/i;
// Theme bundles and standalone selectors are emitted outside /_nuxt/.
const themeSheet = /^\/themes\/(?:selectors\/[a-z][a-z0-9-]*|[a-z][a-z0-9-]*(?:\.[\w-]+)?)\.css$/;
/** The workspace shell and shipped assets. Never proxy an image URL or upload. */
export function tenantPath(path: string, method: string) {
    if (tenantApi.test(path)) return 'api';
    if (method !== 'GET' && method !== 'HEAD') return;
    if (path === '/or3/portable-frame') return 'asset';
    if (path === '/' || path === '/openrouter-callback' || /^\/(?:chat|docs)(?:\/[a-zA-Z0-9_-]{1,128})?$/.test(path)) return 'shell';
    if (path.includes('..')) return;
    if (/^\/_plugins\/host-(?:sdk|vue|render-proof)\.mjs$/.test(path)) return 'asset';
    // Nuxt joins shared chunk names with ~. Keep the wider alphabet scoped to built assets.
    if (path === '/manifest.webmanifest' || /^\/_nuxt\/[a-zA-Z0-9_.~\/-]+$/.test(path)) return 'asset';
    if (!/^\/[a-zA-Z0-9_.\/-]+$/.test(path)) return;
    if (themeSheet.test(path) ||
        (/^\/(?:themes|logos|agent-birds|agent-harnesses|chat-artwork|fonts|liquid-glass)\//.test(path) && image.test(path)) ||
        (path.indexOf('/', 1) === -1 && image.test(path))) return 'asset';
}

export function guardTenant(origin: string, workspaceOrigin = '', main = '') {
    // A stale DNS record after a rollback must never expose the Cloud app
    // on a workspace hostname. Without an active site resolveHost returns 404.
    const suffixes = [origin, workspaceOrigin || workspaceSite(origin)]
        .filter(Boolean).map(base => '.' + new URL(base).hostname);
    const tenant = (host?: string) => suffixes.some(suffix => host?.endsWith(suffix));
    return defineEventHandler(event => {
        const host = getHeader(event, 'host')?.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
        const forwarded = getHeader(event, 'x-forwarded-host')?.split(',')[0]?.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
        const path = event.node.req.url?.split('?')[0] ?? '';
        if (!tenant(host) && !tenant(forwarded)) {
            if (!main) return;
            const authority = getHeader(event, 'host')?.toLowerCase();
            const via = getHeader(event, 'x-forwarded-host')?.toLowerCase();
            if (authority === main && (!via || via === main)) return;
            if (!via && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') &&
                ['GET', 'HEAD'].includes(event.method) && (path === '/api/ready' || path === '/api/health')) return;
            throw missing();
        }
        const purpose = tenantPath(path, event.method);
        // The remote profile has no ambient cloud session, including on its error page.
        const cookie = getCookie(event, '__Host-or3-remote');
        delete event.node.req.headers.cookie;
        delete event.node.req.headers.authorization;
        event.context.nuxt = { ...event.context.nuxt, noSSR: true };
        setResponseHeader(event, 'Referrer-Policy', 'no-referrer');
        setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
        if (purpose !== 'asset') setResponseHeader(event, 'Cache-Control', 'private, no-store');
        const hostname = checkedHost(event);
        const directory = remoteDirectory();
        if (!purpose || !tenant(hostname) || !directory || directory.cloudOrigin !== origin || directory.workspaceOrigin !== workspaceOrigin) throw missing();
        const target = directory.resolveHost(hostname, Date.now());
        if (!target) throw missing();
        if (target.legacy) {
            // Keep old Mac builds usable until they can bind passkeys to the custom host.
            if (purpose !== 'shell') throw missing();
            return sendRedirect(event, directory.origin(target.slug) + path, 302);
        }
        if (purpose === 'api') event.context.remoteAccessCookie = cookie;
        if (purpose === 'shell') event.context.remoteAccessShell = 'https://' + hostname;
    });
}
