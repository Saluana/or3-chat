import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleOptions } from '@vite-pwa/nuxt';
import { loadNuxtConfig } from '@nuxt/kit';
import { generateClassicSW } from '@vite-pwa/workbox-build';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    documentationIndex, publicAsset, publicDocument, publicResponse, pwaRuntimeCaching, staticPayloadAliases,
} from '../../shared/config/pwa-cache';

function input(path: string, destination: RequestDestination = 'image', headers = {}) {
    const url = new URL(path, 'https://or3.test');
    const request = new Request(url, { headers });
    Object.defineProperty(request, 'destination', { value: destination });
    return { sameOrigin: url.origin === 'https://or3.test', request, url };
}

afterEach(() => vi.unstubAllGlobals());

describe('public service worker routes', () => {
    it('builds a worker that waits for open clients and retains explicit activation', async () => {
        const config = await loadNuxtConfig({ cwd: process.cwd() }) as { pwa?: ModuleOptions };
        expect(config.pwa?.registerType).toBe('prompt');
        const dir = mkdtempSync(join(tmpdir(), 'or3-worker-'));
        try {
            writeFileSync(join(dir, '200.html'), 'shell');
            const swDest = join(dir, 'sw.js');
            await generateClassicSW({
                ...config.pwa!.generateSW, globDirectory: dir, globPatterns: ['*.html'], swDest,
            });
            const source = readFileSync(swDest, 'utf8');
            const workboxCall = vi.fn(function () {});
            const skipWaiting = vi.fn();
            const listeners: Record<string, (event: unknown) => void> = {};
            const self = {
                // The classic runtime exports minified helper names.
                workbox: { workbox: new Proxy({}, { get: () => workboxCall }) },
                skipWaiting,
                addEventListener: (name: string, listener: (event: unknown) => void) => {
                    listeners[name] = listener;
                },
            };
            runInNewContext(source, { self, importScripts: vi.fn() });
            expect(workboxCall).toHaveBeenCalledWith(
                [expect.objectContaining({ url: '200.html' })],
                expect.objectContaining({ parallel: { enabled: true, concurrency: 8 } }),
            );
            expect(skipWaiting).not.toHaveBeenCalled();
            listeners.message!({ data: { type: 'SKIP_WAITING' } });
            expect(skipWaiting).toHaveBeenCalledOnce();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('matches build-versioned static payloads without stripping other query data', () => {
        const build = '?_b=094b4ebf-9166-41ef-ac8c-e62801fff43c';
        for (const path of ['/_payload.json', '/openrouter-callback/_payload.json']) {
            const { url } = input(path + build);
            expect(staticPayloadAliases({ url }).map(alias => alias.pathname + alias.search)).toEqual([path]);
            expect(url.search).toBe(build);
            expect(staticPayloadAliases(input(path + build + '&code=secret'))).toEqual([]);
        }
        expect(staticPayloadAliases(input('/api/session' + build))).toEqual([]);
        expect(staticPayloadAliases(input('/_payload.json?_b=anything'))).toEqual([]);
    });

    it('only admits same-origin public requests with the expected destination and query', () => {
        expect(publicAsset(input('/logos/test.svg'))).toBe(true);
        expect(publicAsset(input('/agent-birds/barry-poses.webp'))).toBe(true);
        expect(publicAsset(input('/_fonts/abc.woff2', 'font'))).toBe(true);
        expect(publicAsset(input('/api/_nuxt_icon/lucide.json?icons=a%2Cb-c', ''))).toBe(true);
        for (const path of [
            'https://remote.test/logos/test.svg', '/logos/a.svg?signature=test',
            '/api/user/a.svg', '/_plugins/asset.svg', '/_nuxt/builds/latest.json',
            '/streamsaver/file.png', '/workspaces/a.webp', '/logos/b/asset.svg',
        ]) expect(publicAsset(input(path))).toBe(false);
        expect(publicAsset(input('/logos/a.svg', ''))).toBe(false);
        expect(publicAsset(input('/logos/a.svg', 'image', { authorization: 'Bearer test' }))).toBe(false);
        expect(publicAsset(input('/api/_nuxt_icon/lucide.json?icons=a&code=test', ''))).toBe(false);
    });

    it('rejects private, varying, redirected, failed and wrong-type responses', async () => {
        const { request } = input('/logos/test.svg');
        const image = (headers = {}, status = 200) => new Response('svg', {
            status, headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', ...headers },
        });
        const valid = image();
        expect(await publicResponse({ request, response: valid })).toBe(valid);
        for (const response of [
            image({ 'Cache-Control': 'Private, max-age=300' }), image({ 'Cache-Control': 'no-store' }),
            image({ Vary: 'Cookie' }), image({ 'Content-Type': 'text/html' }), image({}, 404),
            Object.defineProperty(image(), 'redirected', { value: true }),
        ]) expect(await publicResponse({ request, response })).toBeNull();
    });

    it('only caches mapped pages whose bytes match this deployment', async () => {
        const { source } = documentationIndex('public');
        const context: { or3PublicDocs?: Record<string, string> } = {};
        runInNewContext(source, context);
        vi.stubGlobal('or3PublicDocs', context.or3PublicDocs);
        const path = '/_documentation/start/overview.md';
        const { request } = input(path, '');
        expect(publicDocument(input(path, ''))).toBe(true);
        expect(publicDocument(input(path + '?code=secret', ''))).toBe(false);
        expect(publicDocument(input('/_documentation/missing.md', ''))).toBe(false);
        const headers = { 'Content-Type': 'text/markdown' };
        const response = new Response(readFileSync('public' + path, 'utf8'), { headers });
        expect(await publicResponse({ request, response })).toBe(response);
        expect(await publicResponse({ request, response: new Response('stale', { headers }) })).toBeNull();
    });

    it('uses only a parameter-free precache fallback on callback navigation', () => {
        for (const shell of ['/200.html', '/openrouter-callback/index.html']) {
            const callback = pwaRuntimeCaching(shell)[0]!;
            expect(callback.handler).toBe('NetworkOnly');
            expect(callback.options?.cacheName).toBeUndefined();
            expect(callback.options?.precacheFallback?.fallbackURL).toBe(shell);
        }
    });

    it('purges callback keys early, then retires old pools and changed pages on activation', async () => {
        const retired: string[] = [];
        const removed: string[] = [];
        const pending: Promise<unknown>[] = [];
        const install: ((event: unknown) => void)[] = [];
        const activate: ((event: unknown) => void)[] = [];
        const self = {
            or3PublicDocs: { '/keep': 'v1', '/change': 'v2' },
            addEventListener: (type: string, listener: (event: unknown) => void) => {
                if (type === 'install') install.push(listener);
                if (type === 'activate') activate.push(listener);
            },
        };
        const caches = {
            delete: async (name: string) => retired.push(name),
            open: async () => ({
                keys: async () => ['keep', 'change', 'gone'].map(name => input('/' + name + '?revision=v1').request),
                delete: (key: Request) => removed.push(new URL(key.url).pathname),
            }),
        };
        runInNewContext(readFileSync('public/sw-bypass-streamsaver.js', 'utf8'), { self, caches, URL });
        expect(retired).toEqual([]);
        install.forEach(run => run({ waitUntil: (p: Promise<unknown>) => pending.push(p) }));
        await Promise.all(pending);
        expect(retired.splice(0)).toEqual(['openrouter-callback-pages']);
        activate.forEach(run => run({ waitUntil: (p: Promise<unknown>) => pending.push(p) }));
        await Promise.all(pending);
        expect(retired).toEqual(['openrouter-callback-pages', 'static-images', 'nuxt-chunks', 'nuxt-fonts', 'nuxt-icons']);
        expect(removed).toEqual(['/change', '/gone']);
    });
});
