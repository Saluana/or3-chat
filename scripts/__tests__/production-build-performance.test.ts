import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { build } from 'vite';
import { compactClientChunksPlugin } from '../../plugins/vite-compact-client-chunks';
import { comparePrecache, inspectProductionBuild } from '../performance/production-build.perf';

const roots: string[] = [];

function fixture(): string {
    const root = resolve(
        process.cwd(),
        'output',
        'test-production-build',
        crypto.randomUUID()
    );
    roots.push(root);
    mkdirSync(resolve(root, 'public', '_nuxt', 'nested'), {
        recursive: true,
    });
    return root;
}

afterEach(async () => {
    const { rm } = await import('node:fs/promises');
    await Promise.all(
        roots
            .splice(0)
            .map((root) => rm(root, { recursive: true, force: true }))
    );
});

describe('production build performance inspection', () => {
    test('summarizes nested JavaScript and CSS artifacts', () => {
        const root = fixture();
        writeFileSync(
            resolve(root, 'public', '_nuxt', 'entry.js'),
            'const entry = "entry";'
        );
        writeFileSync(
            resolve(root, 'public', '_nuxt', 'nested', 'lazy.js'),
            'const lazy = "lazy chunk";'.repeat(4)
        );
        writeFileSync(
            resolve(root, 'public', '_nuxt', 'entry.css'),
            'body { color: red; }'
        );

        const stats = inspectProductionBuild(root);

        expect(stats.javascript.files).toBe(2);
        expect(stats.javascript.rawBytes).toBeGreaterThan(100);
        expect(stats.javascript.gzipBytes).toBeGreaterThan(0);
        expect(stats.javascript.largest?.path).toBe(
            'public/_nuxt/nested/lazy.js'
        );
        expect(stats.css.files).toBe(1);
        expect(stats.css.rawBytes).toBe(20);
        expect(stats.precache).toEqual({ present: false, files: 0, rawBytes: 0, gzipBytes: 0, missing: [] });
        expect(stats.rootHtml).toMatchObject({ present: false, modulepreload: { files: 0 }, prefetch: { files: 0 } });
    });

    test.each([
        ['200.html', 600_000, '1', 1],
        ['index.html', 1_050_000, '0', 0],
    ] as const)('reports %s budgets even when an override fails', (shell, limit, override, exitCode) => {
        const cwd = fixture();
        const root = resolve(cwd, '.output/public');
        mkdirSync(resolve(root, '_nuxt'), { recursive: true });
        writeFileSync(resolve(root, '_nuxt/entry.js'), 'export {}');
        writeFileSync(resolve(root, '_nuxt/entry.css'), 'body {}');
        writeFileSync(resolve(root, 'sw.js'), 'i([{url:"_nuxt/entry.js",revision:null}]);');
        writeFileSync(resolve(root, shell), '<link rel="modulepreload" href="/_nuxt/entry.js">');
        const result = spawnSync('bun', ['--no-env-file', resolve('scripts/performance/production-build.perf.ts')], {
            cwd, encoding: 'utf8',
            env: { PATH: process.env.PATH, OR3_PERF_OUTPUT_DIR: '.', OR3_PERF_MAX_TOTAL_JS_BYTES: override },
        });
        expect(result.status, result.stderr).toBe(exitCode);
        const { budgets } = JSON.parse(readFileSync(resolve(cwd, 'production-build-assets.json'), 'utf8'));
        expect(Object.keys(budgets)).toHaveLength(15);
        expect(budgets.totalJavascriptRawBytes).toEqual({
            actual: 9, limit: exitCode ? 1 : 16_500_000, direction: 'max', passed: !exitCode,
        });
        expect(budgets.rootModulepreloadGzipBytes.limit).toBe(limit);
        expect(budgets.rootPrefetchFiles.limit).toBe(0);
        if (exitCode) expect(result.stderr).toContain('totalJavascriptRawBytes: 9 must be <= 1');
        else expect(result.stdout).toContain('are within budget; report=production-build-assets.json');
    });

    test('summarizes precache, resource hints, and precompressed assets', () => {
        const root = fixture();
        const publicRoot = resolve(root, 'public');
        const entryPath = resolve(publicRoot, '_nuxt', 'entry.js');
        const cssPath = resolve(publicRoot, '_nuxt', 'entry.css');
        const entry = 'const entry = "entry";'.repeat(80);
        const css = 'body { color: red; }'.repeat(80);
        writeFileSync(entryPath, entry);
        writeFileSync(cssPath, css);
        writeFileSync(`${entryPath}.gz`, 'gzip');
        writeFileSync(`${entryPath}.br`, 'brotli');
        writeFileSync(`${cssPath}.gz`, 'gzip');
        writeFileSync(`${cssPath}.br`, 'brotli');
        writeFileSync(
            resolve(publicRoot, 'sw.js'),
            'self.precacheAndRoute([{url:"_nuxt/entry.js",revision:null},{url:"_nuxt/entry.css",revision:null}],{});'
        );
        writeFileSync(
            resolve(publicRoot, 'index.html'),
            [
                '<link href="/_nuxt/entry.js" rel="modulepreload">',
                '<link rel="prefetch" href="/_nuxt/entry.css">',
            ].join('')
        );

        const stats = inspectProductionBuild(root);

        expect(stats.precache).toMatchObject({
            present: true,
            files: 2,
            rawBytes: Buffer.byteLength(entry) + Buffer.byteLength(css),
            missing: [],
        });
        expect(stats.rootHtml.modulepreload).toMatchObject({
            files: 1,
            rawBytes: Buffer.byteLength(entry),
            missing: [],
        });
        expect(stats.rootHtml.prefetch).toMatchObject({
            files: 1,
            rawBytes: Buffer.byteLength(css),
            missing: [],
        });
        expect(stats.compression).toMatchObject({
            eligibleFiles: 2,
            gzipFiles: 2,
            brotliFiles: 2,
            missingGzip: [],
            missingBrotli: [],
        });
    });

    test('reports revision and filename churn with Brotli and raw fallbacks', () => {
        const previous = fixture();
        const current = fixture();
        for (const root of [previous, current]) {
            const version = root === previous ? 'old' : 'new';
            writeFileSync(resolve(root, 'public/sw.js'),
                `self.precacheAndRoute([{url:"200.html",revision:"${version}"},{url:"_nuxt/${version}.mjs",revision:null},{url:"a.css",revision:"same"}],{});`);
        }
        writeFileSync(resolve(current, 'public/200.html'), 'shell');
        writeFileSync(resolve(current, 'public/200.html.br'), 'br');
        writeFileSync(resolve(current, 'public/_nuxt/new.mjs'), 'worker');
        writeFileSync(resolve(current, 'public/a.css'), 'body {}');
        expect(comparePrecache(previous, current)).toEqual({
            previousFiles: 3, currentFiles: 3, changedFiles: 2, removedFiles: 2,
            changedRawBytes: 11, changedEncodedBytes: 8,
        });
        expect(comparePrecache(current, current).changedFiles).toBe(0);
        const stats = inspectProductionBuild(current);
        expect(stats.modules.rawBytes).toBe(6);
        expect(stats.allCss.files).toBe(1);
        expect(stats.css.files).toBe(0);
    });

    test('reads minified Workbox 8 calls and rejects dynamic manifest entries', () => {
        const root = fixture();
        const worker = resolve(root, 'public/sw.js');
        writeFileSync(resolve(root, 'public/200.html'), 'shell');
        writeFileSync(worker, 'self.skipWaiting();');
        expect(inspectProductionBuild(root).precache).toMatchObject({
            present: false, files: 0, missing: ['public/sw.js:precache-manifest'],
        });
        writeFileSync(worker, 'i([{url:`200.html`,revision:`abc`}],{parallel:{enabled:!0,concurrency:8}});');
        expect(inspectProductionBuild(root).precache).toMatchObject({ files: 1, rawBytes: 5, missing: [] });
        writeFileSync(worker, 'i([{url:buildUrl(),revision:null}],{});');
        expect(() => inspectProductionBuild(root)).toThrow('Expected literal precache URL');
    });

    test('rejects a missing production output', () => {
        const root = resolve(
            process.cwd(),
            'output',
            'test-production-build',
            crypto.randomUUID()
        );
        expect(() => inspectProductionBuild(root)).toThrow(
            'Production client assets are missing'
        );
    });
});

describe('production client bundle formatting', () => {
    async function compile(source: string, sourcemap = false) {
        const root = fixture();
        const entry = resolve(root, 'entry.mjs');
        writeFileSync(entry, source);
        await build({
            configFile: false,
            root,
            publicDir: false,
            logLevel: 'silent',
            plugins: [compactClientChunksPlugin()],
            build: {
                outDir: resolve(root, 'dist'),
                sourcemap,
                minify: 'terser',
                terserOptions: { maxWorkers: 1, compress: { passes: 2 } },
                rolldownOptions: {
                    input: entry,
                    preserveEntrySignatures: 'strict',
                    output: { format: 'es', entryFileNames: 'bundle.mjs' },
                },
            },
        });
        return resolve(root, 'dist', 'bundle.mjs');
    }

    test('emits executable modules preserving token strings, regexes and live bindings', async () => {
        const output = await compile(String.raw`
            const table = { 0: "word", 1: "'quote'", 2: "雪\nline" };
            export let sequence = 0;
            export function next() { return ++sequence; }
            export function read() {
                return { tokens: Object.values(table), quoted: /['"\\]/.test('"'), unicode: "🙂" };
            }
        `);
        const emitted = await import(pathToFileURL(output).href) as {
            read(): unknown; next(): number; sequence: number;
        };
        expect(emitted.read()).toEqual({ tokens: ['word', "'quote'", '雪\nline'], quoted: true, unicode: '🙂' });
        expect(emitted.next()).toBe(1);
        expect(emitted.next()).toBe(2);
        expect(emitted.sequence).toBe(2);
    });

    test('preserves debug stack traces to the original throw site', async () => {
        const output = await compile([
            'export const text = "雪\\nquote: \\"";',
            'export function fail() {',
            '    throw new Error("source-map-fixture");',
            '}',
        ].join('\n'), true);
        const stack = execFileSync(process.execPath, [
            '--enable-source-maps', '--input-type=module', '-e',
            `const emitted = await import(${JSON.stringify(pathToFileURL(output).href)});
             try { emitted.fail(); } catch (error) { console.log(error.stack); }`,
        ], { encoding: 'utf8' });
        expect(stack).toContain('Error: source-map-fixture');
        expect(stack).toMatch(/entry\.mjs:3:11\b/);
    });
});
