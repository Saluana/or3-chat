import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RuntimeCaching } from '@vite-pwa/workbox-build/types';

// Workbox serializes these callbacks into sw.js. They must be self-contained.
type Match = { sameOrigin: boolean; request: Request; url: URL };

// Nuxt requests static payloads with a build ID, while the precache contains
// their physical paths. Never strip other parameters, especially callback data.
export function staticPayloadAliases({ url }: { url: URL }): URL[] {
    if (!url.pathname.endsWith('/_payload.json') ||
        !/^\?_b=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(url.search)) return [];
    return [new URL(url.pathname, url.origin)];
}

export function publicAsset({ sameOrigin, request, url }: Match) {
    if (!sameOrigin || request.method !== 'GET' || request.headers.has('authorization') ||
        request.headers.has('range') || request.cache === 'no-store') return false;
    if (request.destination === '' && /^\/api\/_nuxt_icon\/[a-z0-9-]+(?:\.json)?$/.test(url.pathname)) {
        return /^\?icons=[a-z0-9-]+(?:(?:,|%2[Cc])[a-z0-9-]+)*$/.test(url.search);
    }
    if (url.search) return false;
    if (request.destination === 'font') return /^\/_fonts\/[\w.-]+\.woff2?$/.test(url.pathname);
    return request.destination === 'image' &&
        /^\/(?:logos|agent-birds|chat-artwork|lock-page|screenshots)\/[\w-]+\.(?:avif|webp|png|jpe?g|svg|ico)$/.test(url.pathname);
}

export async function publicResponse({ request, response }: { request: Request; response: Response }) {
    if (response.status !== 200 || response.redirected || response.type === 'opaque' ||
        /\b(?:private|no-store|no-cache)\b/i.test(response.headers.get('cache-control') || '') ||
        /(?:\*|\bcookie\b|\bauthorization\b)/i.test(response.headers.get('vary') || '')) return null;
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || '';
    const path = new URL(request.url).pathname;
    if (path.startsWith('/_documentation/')) {
        if (!/^(?:text\/(?:markdown|plain|x-markdown)|application\/octet-stream)$/.test(type)) return null;
        const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer());
        const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        return hash === globalThis.or3PublicDocs[path] ? response : null;
    }
    const expected = request.destination === 'image'
        ? /^image\/(?:avif|webp|png|jpeg|svg\+xml|vnd\.microsoft\.icon|x-icon)$/
        : request.destination === 'font' ? /^font\/woff2?$/ : /^application\/json$/;
    return expected.test(type) ? response : null;
}

export function pwaRuntimeCaching(callbackShell: string, offlineShell?: string): RuntimeCaching[] {
    return [
        {
            urlPattern: ({ sameOrigin, request, url }) => sameOrigin &&
                request.mode === 'navigate' && /^\/openrouter-callback\/?$/.test(url.pathname),
            handler: 'NetworkOnly',
            options: {
                plugins: [{ requestWillFetch: async ({ request }) => new Request(request, { cache: 'no-store' }) }],
                precacheFallback: { fallbackURL: callbackShell },
            },
        },
        {
            urlPattern: ({ request, sameOrigin }) => sameOrigin && request.mode === 'navigate',
            handler: 'NetworkOnly',
            ...(offlineShell && { options: { precacheFallback: { fallbackURL: offlineShell } } }),
        },
        {
            urlPattern: publicDocument,
            handler: 'CacheFirst',
            options: {
                cacheName: 'or3-public-docs-v1',
                fetchOptions: { credentials: 'omit' },
                plugins: [{
                    cacheKeyWillBeUsed: async ({ request }) => {
                        const url = new URL(request.url);
                        url.searchParams.set('revision', globalThis.or3PublicDocs[url.pathname]!);
                        return url.href;
                    },
                    cacheWillUpdate: publicResponse,
                }],
                expiration: { maxEntries: 64 },
            },
        },
        // Current build chunks and workers are already in the install manifest.
        // Never persist arbitrary /_nuxt/ URLs (including update metadata).
        {
            urlPattern: publicAsset,
            handler: 'CacheFirst',
            options: {
                cacheName: 'or3-public-assets-v1',
                fetchOptions: { credentials: 'omit' },
                plugins: [{
                    // Do not retain arbitrary caller headers on a public key.
                    cacheKeyWillBeUsed: async ({ request }) => request.url,
                    cacheWillUpdate: publicResponse,
                }],
                expiration: { maxEntries: 250, maxAgeSeconds: 7 * 24 * 60 * 60 },
            },
        },
    ];
}

// The generated index is imported before the Workbox routes register.
declare global {
    var or3PublicDocs: Record<string, string>;
}

export function publicDocument({ sameOrigin, request, url }: Match) {
    return sameOrigin && request.method === 'GET' && !url.search &&
        request.destination === '' && !request.headers.has('authorization') &&
        !request.headers.has('range') && request.cache !== 'no-store' &&
        Object.hasOwn(globalThis.or3PublicDocs, url.pathname);
}

export function documentationIndex(publicDir: string) {
    const map = JSON.parse(readFileSync(join(publicDir, '_documentation/docmap.json'), 'utf8')) as {
        sections: { files: { path: string }[] }[];
    };
    const revisions: Record<string, string> = {};
    for (const { path } of map.sections.flatMap(section => section.files)) {
        if (!/^(\/[\w-]+)+$/.test(path)) throw new Error('Invalid public documentation path');
        const url = '/_documentation' + path + '.md';
        revisions[url] = createHash('sha256').update(readFileSync(join(publicDir, url))).digest('hex');
    }
    const source = 'globalThis.or3PublicDocs=' + JSON.stringify(revisions) + ';';
    const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
    return { source, filename: 'sw-docs-' + hash + '.js' };
}
