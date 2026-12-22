/* @vitest-environment node */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { zipSync } from 'fflate';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import {
    inspectExtensionArchive,
    resolveExtensionInstallLimits,
    ExtensionAlreadyInstalledError,
    installExtensionFromZip,
    stageV2PluginPackageFromZip,
} from '../install';
import { EXTENSIONS_BASE_DIR } from '../paths';
import {
    invalidateExtensionsCache,
    listInstalledExtensions,
    uninstallExtension,
} from '../extension-manager';

function makeZip(entries: Record<string, string>): Buffer {
    const data: Record<string, Uint8Array> = {};
    for (const [key, value] of Object.entries(entries)) {
        data[key] = Buffer.from(value, 'utf8');
    }
    return Buffer.from(zipSync(data));
}

async function cleanup(id: string) {
    await fs.rm(join(EXTENSIONS_BASE_DIR, 'plugins', id), { recursive: true, force: true });
    await fs.rm(join(EXTENSIONS_BASE_DIR, 'themes', id), { recursive: true, force: true });
    await fs.rm(join(process.cwd(), 'app', 'theme', id), { recursive: true, force: true });
    await fs.rm(join(EXTENSIONS_BASE_DIR, '.tmp'), { recursive: true, force: true });
}

describe('installExtensionFromZip', () => {
    afterEach(async () => {
        vi.restoreAllMocks();
        await cleanup('test-plugin');
        await cleanup('test-declarative-theme');
    });

    it.each(['.', '_new', '-new', '.new'])('refuses new unsafe id %s before a swap', async (id) => {
        const zip = makeZip({ 'or3.manifest.json': JSON.stringify({ kind: 'plugin', id, name: 'Test', version: '1' }) });
        await expect(inspectExtensionArchive(zip)).rejects.toThrow('Invalid manifest');
        await expect(installExtensionFromZip(zip, true)).rejects.toThrow('Invalid manifest');
    });

    it('keeps older punctuation-prefixed installs manageable', async () => {
        const id = '_test-legacy-plugin';
        const root = join(EXTENSIONS_BASE_DIR, 'plugins', id);
        await fs.mkdir(root, { recursive: true });
        try {
            await fs.writeFile(join(root, 'or3.manifest.json'), JSON.stringify({ kind: 'plugin', id, name: 'Legacy', version: '1' }));
            invalidateExtensionsCache();
            expect(await listInstalledExtensions()).toContainEqual(expect.objectContaining({ id }));
            await uninstallExtension('plugin', id);
            await expect(fs.access(root)).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
            await cleanup(id);
        }
    });

    it('bounds inflation at inspection and in both installation lanes, including the manifest', async () => {
        const zip = makeZip({ 'or3.manifest.json': ' '.repeat(100_000) });
        const limits = resolveExtensionInstallLimits({ maxTotalBytes: 1024 });
        await expect(inspectExtensionArchive(zip, limits)).rejects.toThrow('byte limit');
        await expect(installExtensionFromZip(zip, false, limits)).rejects.toThrow('byte limit');
        await expect(stageV2PluginPackageFromZip(zip, limits)).rejects.toThrow('byte limit');
    });

    it('refuses symlinks and corrupt checksums before inspection', async () => {
        const zip = makeZip({ 'or3.manifest.json': JSON.stringify({ kind: 'plugin', id: 'test-plugin', name: 'Test', version: '1' }) });
        const central = zip.indexOf(Buffer.from([80, 75, 1, 2]));
        zip.writeUInt16LE(0xa1ff, central + 40);
        await expect(inspectExtensionArchive(zip)).rejects.toThrow('symlink');
        zip.writeUInt16LE(0, central + 40);
        zip.writeUInt32LE(0, central + 16);
        zip.writeUInt32LE(0, 14);
        await expect(inspectExtensionArchive(zip)).rejects.toThrow('CRC-32');
    });

    it('rejects missing manifest', async () => {
        const zip = makeZip({ 'index.js': 'console.log("hi")' });
        await expect(installExtensionFromZip(zip, false)).rejects.toThrow(
            'Missing or3.manifest.json'
        );
    });

    it('rejects invalid manifest', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({ id: 'x' }),
            'index.js': 'console.log("hi")',
        });
        await expect(installExtensionFromZip(zip, false)).rejects.toThrow('Invalid manifest');
    });

    it('rejects undeclared V2 manifest fields before installation', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Strict V2',
                version: '2.0.0',
                capabilities: [],
                manifestVersion: 2,
                engines: { or3: '^0.2.0', pluginApi: '^2.0.0' },
                runtime: {
                    client: {
                        entry: 'index.js',
                        format: 'esm',
                        isolation: 'host',
                    },
                },
                requestedGrants: [],
                features: { required: [], optional: [] },
                dependencies: { required: [], optional: [] },
                trust: 'trusted-host',
                settings: { version: 1 },
                stateCompatibility: {
                    version: 1,
                    reads: { minimum: 1, maximum: 1 },
                    rollback: 'safe',
                },
                undeclaredV2Field: true,
            }),
            'index.js': 'throw new Error("must not execute")',
        });

        await expect(installExtensionFromZip(zip, false)).rejects.toThrow('Invalid manifest');
        await expect(
            fs.access(join(EXTENSIONS_BASE_DIR, 'plugins', 'test-plugin'))
        ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('stages a V2 package outside the legacy extension inventory', async () => {
        const zip = makeZip({
            'package/or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-v2-package',
                name: 'Test V2 Package',
                version: '2.0.0',
                capabilities: [],
                manifestVersion: 2,
                engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
                runtime: {
                    server: {
                        routes: [
                            {
                                method: 'GET',
                                path: 'health',
                                handler: 'server.mjs',
                            },
                        ],
                    },
                },
                requestedGrants: [],
                features: { required: [], optional: [] },
                dependencies: { required: [], optional: [] },
                trust: 'trusted-host',
                settings: { version: 1 },
                stateCompatibility: {
                    version: 1,
                    reads: { minimum: 1, maximum: 1 },
                    rollback: 'safe',
                },
            }),
            'package/server.mjs': 'export default () => ({ ok: true });',
            'package/THIRD_PARTY_NOTICES': 'Dependency notices.',
        });

        const staged = await stageV2PluginPackageFromZip(zip);
        expect(staged.manifest.id).toBe('test-v2-package');
        await expect(fs.access(join(staged.sourceRoot, 'server.mjs'))).resolves.toBeUndefined();
        await expect(fs.readFile(join(staged.sourceRoot, 'THIRD_PARTY_NOTICES'), 'utf8'))
            .resolves.toBe('Dependency notices.');
        await expect(
            fs.access(join(EXTENSIONS_BASE_DIR, 'plugins', 'test-v2-package'))
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await staged.cleanup();
    });

    it('rejects files outside a nested V2 package root', async () => {
        const zip = makeZip({
            'package/or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-v2-package',
                name: 'Test V2 Package',
                version: '2.0.0',
                capabilities: [],
                manifestVersion: 2,
                engines: { or3: '^0.3.0', pluginApi: '^2.0.0' },
                runtime: {
                    server: {
                        routes: [
                            { method: 'GET', path: 'health', handler: 'server.mjs' },
                        ],
                    },
                },
                requestedGrants: [],
                features: { required: [], optional: [] },
                dependencies: { required: [], optional: [] },
                trust: 'trusted-host',
                settings: { version: 1 },
                stateCompatibility: {
                    version: 1,
                    reads: { minimum: 1, maximum: 1 },
                    rollback: 'safe',
                },
            }),
            'package/server.mjs': 'export default () => ({ ok: true });',
            'unrelated.txt': 'must not be silently decompressed',
        });

        await expect(stageV2PluginPackageFromZip(zip)).rejects.toThrow(
            'Archive contains files outside the package root'
        );
    });

    it('rejects unsafe manifest ids', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: '../evil',
                name: 'Bad',
                version: '0.0.1',
                capabilities: [],
            }),
        });

        await expect(installExtensionFromZip(zip, false)).rejects.toThrow('Invalid manifest');
    });

    it('rejects an archive whose kind does not match the requested install surface', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'wrong-kind-plugin',
                name: 'Wrong Kind',
                version: '0.0.1',
                capabilities: [],
            }),
            'index.js': 'export default {}',
        });

        await expect(
            installExtensionFromZip(zip, false, undefined, 'theme')
        ).rejects.toThrow('Extension kind mismatch');
    });

    it('requires theme ids to use lower-kebab-case', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'theme',
                id: 'Theme_With_Underscores',
                name: 'Bad Theme ID',
                version: '0.0.1',
                capabilities: [],
            }),
            'theme.ts': 'export default {}',
        });

        await expect(
            installExtensionFromZip(zip, false, undefined, 'theme')
        ).rejects.toThrow('lower-kebab-case');
    });

    function themeZip(fields: Record<string, unknown>) {
        const id = 'test-declarative-theme';
        return makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'theme', id, name: 'Test', version: '0.0.1',
                capabilities: [], themeTrust: 'declarative',
            }),
            'or3.theme.json': JSON.stringify({
                name: id,
                colors: { primary: '#3366ff', secondary: '#6633ff', surface: '#ffffff' },
                ...fields,
            }),
        });
    }

    it.each<Record<string, unknown>>([
        { cssSelectors: { '} body {': {} } },
        { cssSelectors: { 'a[href="open]': {} } },
        { cssSelectors: { ':is(.bad': {} } },
        { cssSelectors: { 'a/*comment*/': {} } },
        { cssSelectors: { 'a': { style: { background: 'url(/local)' } } } },
        { backgrounds: { sidebar: { image: 'https://example.com/bg.png' } } },
        { backgrounds: { dark: { content: { base: { image: './../escape' } } } } },
        { palette: { 'bad;key': '#fff' } },
        { colors: { primary: '#fff', secondary: '#fff', surface: '#fff', 'bad;key': '#fff' } },
        { fonts: { sans: 'Arial; color: red' } },
        { darkColors: { primary: 123 } },
        { colors: { primary: 123 } },
        { behavior: './behavior.ts' },
        { customComponents: {} },
        { ui: { constructor: {} } },
        { ui: { ['__proto__']: {} } },
    ])('rejects unsafe declarative fields %j', async fields => {
        await expect(installExtensionFromZip(themeZip(fields), false, undefined, 'theme'))
            .rejects.toThrow('Invalid declarative theme');
    });

    it.each(['copy', 'link'])('restores source and %s projection on a failed replacement', async mode => {
        const id = 'test-declarative-theme';
        const root = join(process.cwd(), 'app', 'theme');
        const target = join(root, id);
        if (mode === 'copy') vi.spyOn(fs, 'symlink').mockRejectedValue(new Error('Unsupported'));
        await installExtensionFromZip(themeZip({ displayName: 'Original' }), false, undefined, 'theme');
        const rename = fs.rename.bind(fs);
        vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
            if (String(from).includes('.or3-stage-') && to === target) throw new Error('Swap failed');
            return rename(from, to);
        });
        await expect(installExtensionFromZip(themeZip({ displayName: 'Replacement' }), true, undefined, 'theme'))
            .rejects.toThrow('Swap failed');
        for (const dir of [target, join(EXTENSIONS_BASE_DIR, 'themes', id)]) {
            expect(await fs.readFile(join(dir, 'theme.ts'), 'utf8')).toContain('Original');
        }
        expect((await fs.readdir(root)).filter(entry => entry.startsWith('.or3-') && entry.includes(id))).toEqual([]);
    });

    it('installs a schema-validated declarative theme without executable source', async () => {
        const definition = {
            name: 'test-declarative-theme',
            displayName: 'Test Declarative Theme',
            fonts: { sans: '"IBM Plex Sans", sans-serif' },
            cssSelectors: { 'button:is(.a, .b)[type="submit"]': { style: { color: 'var(--md-primary)' } } },
            backgrounds: {
                content: { base: { image: './assets/bg.webp' }, overlay: { image: '/overlay.png' } },
                sidebar: { image: 'internal-file://sidebar' },
            },
            palette: { accent: 'oklch(70% 0.1 80)' },
            darkColors: { accent: 'color-mix(in srgb, red, blue)' },
            colors: {
                primary: '#3366ff',
                secondary: '#6633ff',
                surface: '#ffffff',
            },
        };
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'theme',
                id: 'test-declarative-theme',
                name: 'Test Declarative Theme',
                version: '0.0.1',
                capabilities: [],
                themeTrust: 'declarative',
            }),
            'or3.theme.json': JSON.stringify(definition),
        });

        const manifest = await installExtensionFromZip(zip, false, undefined, 'theme');
        expect(manifest.themeTrust).toBe('declarative');
        await expect(
            fs.readFile(
                join(EXTENSIONS_BASE_DIR, 'themes', 'test-declarative-theme', 'theme.ts'),
                'utf8'
            )
        ).resolves.toContain('"name": "test-declarative-theme"');
    });

    it('rejects executable files in a declarative theme', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'theme',
                id: 'test-declarative-theme',
                name: 'Test Declarative Theme',
                version: '0.0.1',
                capabilities: [],
                themeTrust: 'declarative',
            }),
            'or3.theme.json': JSON.stringify({
                name: 'test-declarative-theme',
                colors: {
                    primary: '#3366ff',
                    secondary: '#6633ff',
                    surface: '#ffffff',
                },
            }),
            'component.vue': '<template><div /></template>',
        });

        await expect(
            installExtensionFromZip(zip, false, undefined, 'theme')
        ).rejects.toThrow('Declarative themes cannot contain executable code');
    });

    it('rejects duplicate runtime routes', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.1',
                capabilities: [],
                runtime: {
                    server: {
                        routes: [
                            {
                                method: 'GET',
                                path: 'hello',
                                handler: 'server/a.get.js',
                            },
                            {
                                method: 'GET',
                                path: 'hello',
                                handler: 'server/b.get.js',
                            },
                        ],
                    },
                },
            }),
        });

        await expect(installExtensionFromZip(zip, false)).rejects.toThrow('Invalid manifest');
    });

    it('rejects TypeScript runtime route handlers', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.1',
                capabilities: [],
                runtime: {
                    server: {
                        routes: [
                            {
                                method: 'GET',
                                path: 'hello',
                                handler: 'server/hello.get.ts',
                            },
                        ],
                    },
                },
            }),
        });

        await expect(installExtensionFromZip(zip, false)).rejects.toThrow('Invalid manifest');
    });

    it('rejects duplicate install when force is false', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.1',
                capabilities: [],
            }),
            'index.js': 'export default {}',
        });

        await installExtensionFromZip(zip, false);
        const duplicate = installExtensionFromZip(zip, false);
        await expect(duplicate).rejects.toBeInstanceOf(ExtensionAlreadyInstalledError);
        await expect(duplicate).rejects.toMatchObject({
            message: expect.stringMatching(/already installed/i),
            code: 'EXTENSION_ALREADY_INSTALLED',
        });

        const marker = join(EXTENSIONS_BASE_DIR, 'plugins', 'test-plugin', 'index.js');
        await expect(fs.readFile(marker, 'utf8')).resolves.toContain('export default');
    });

    it('replaces an existing install atomically when forced', async () => {
        const first = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.1',
                capabilities: [],
            }),
            'marker.txt': 'v1',
        });
        const second = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.2',
                capabilities: [],
            }),
            'marker.txt': 'v2',
        });

        await installExtensionFromZip(first, false);
        await installExtensionFromZip(second, true);

        const marker = join(EXTENSIONS_BASE_DIR, 'plugins', 'test-plugin', 'marker.txt');
        await expect(fs.readFile(marker, 'utf8')).resolves.toBe('v2');
    });

    it('install -> inventory preserves runtime -> uninstall validates ids', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.1',
                capabilities: [],
                runtime: {
                    client: { entry: 'plugin.client.ts' },
                    server: {
                        routes: [
                            {
                                method: 'GET',
                                path: 'hello',
                                handler: 'server/hello.get.js',
                            },
                        ],
                    },
                },
            }),
            'plugin.client.ts': 'export default {}',
            'server/hello.get.js': 'export default () => ({ ok: true })',
        });

        const manifest = await installExtensionFromZip(zip, true);
        expect(manifest.runtime?.client?.entry).toBe('plugin.client.ts');
        expect(manifest.runtime?.server?.routes).toHaveLength(1);
        invalidateExtensionsCache();
        const installed = await listInstalledExtensions();
        const record = installed.find((item) => item.id === 'test-plugin');
        expect(record?.runtime?.client?.entry).toBe('plugin.client.ts');
        expect(record?.runtime?.server?.routes?.[0]?.handler).toBe('server/hello.get.js');

        await expect(uninstallExtension('plugin', '../evil')).rejects.toThrow(
            'Invalid extension id'
        );
        await uninstallExtension('plugin', 'test-plugin');
        invalidateExtensionsCache();
        const after = await listInstalledExtensions();
        expect(after.some((item) => item.id === 'test-plugin')).toBe(false);
    });

    it('keeps the previous install when a forced replacement fails extraction', async () => {
        const good = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.1',
                capabilities: [],
            }),
            'marker.txt': 'keep-me',
        });
        const bad = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.2',
                capabilities: [],
            }),
            '../escape.bin': 'nope',
        });

        await installExtensionFromZip(good, false);
        await expect(installExtensionFromZip(bad, true)).rejects.toThrow('Invalid archive path');

        const marker = join(EXTENSIONS_BASE_DIR, 'plugins', 'test-plugin', 'marker.txt');
        await expect(fs.readFile(marker, 'utf8')).resolves.toBe('keep-me');
    });

    it('rejects disallowed file types without leaving a partial install', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.1',
                capabilities: [],
            }),
            'payload.exe': 'MZ',
        });

        await expect(installExtensionFromZip(zip, false)).rejects.toThrow(
            'Extension type not allowed'
        );
        await expect(
            fs.access(join(EXTENSIONS_BASE_DIR, 'plugins', 'test-plugin'))
        ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects absolute archive entry paths', async () => {
        const zip = makeZip({
            'or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Test',
                version: '0.0.1',
                capabilities: [],
            }),
            '/tmp/evil.js': 'export default {}',
        });

        await expect(installExtensionFromZip(zip, false)).rejects.toThrow('Invalid archive path');
    });

    it('accepts nested zip prefix and installs at package root', async () => {
        const zip = makeZip({
            'pkg/': '',
            'pkg/or3.manifest.json': JSON.stringify({
                kind: 'plugin',
                id: 'test-plugin',
                name: 'Nested',
                version: '0.0.1',
                capabilities: [],
                runtime: { client: { entry: 'plugin.client.js' } },
            }),
            'pkg/plugin.client.js': 'export default {}',
            'pkg/readme': 'ok',
        });

        await installExtensionFromZip(zip, false);
        invalidateExtensionsCache();
        const installed = await listInstalledExtensions();
        const record = installed.find((item) => item.id === 'test-plugin');
        expect(record?.runtime?.client?.entry).toBe('plugin.client.js');
        await expect(
            fs.readFile(
                join(EXTENSIONS_BASE_DIR, 'plugins', 'test-plugin', 'plugin.client.js'),
                'utf8'
            )
        ).resolves.toContain('export default');
    });

});
