import { testV2Package } from '../../packages/plugin-sdk/src/cli/test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    readPackageZip,
    writeDeterministicPackageZip,
} from '../../packages/plugin-sdk/src/cli/archive';
import { buildV2Package } from '../../packages/plugin-sdk/src/cli/build';
import { checkV2PackageConformance } from '../../packages/plugin-sdk/src/cli/conformance';
import { createV2Package } from '../../packages/plugin-sdk/src/cli/create';
import { resolveDevHost } from '../../packages/plugin-sdk/src/cli/dev';
import { runPluginCli } from '../../packages/plugin-sdk/src/cli/index';
import { inspectV2Package } from '../../packages/plugin-sdk/src/cli/inspect';
import { packV2Package } from '../../packages/plugin-sdk/src/cli/pack';
import { validateV2Package } from '../../packages/plugin-sdk/src/cli/validate';
import { verifyPackageTree } from '../../packages/plugin-sdk/src/package-tree';
import { checkV2PackageConformance as hostCheckV2PackageConformance } from '../../scripts/plugin-runtime/check-v2-package-conformance';
import { buildArtifacts as buildPortableTemplateArtifacts } from '../../packages/plugin-sdk/templates/portable-v1/.authoring/profile.config.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');

const tempRoots: string[] = [];

afterEach(() => {
    while (tempRoots.length) {
        const root = tempRoots.pop();
        if (root) rmSync(root, { recursive: true, force: true });
    }
});

function tempDir(prefix: string): string {
    const root = mkdtempSync(resolve(tmpdir(), prefix));
    tempRoots.push(root);
    return root;
}

function createPortable(prefix: string): string {
    const directory = resolve(tempDir(prefix), 'plugin');
    createV2Package({ pluginId: 'or3.demo-portable', directory });
    return directory;
}

describe('@or3/plugin-sdk standalone CLI', () => {
    it('requires an SDK source and build output at the executable boundary', async () => {
        const directory = resolve(tempDir('or3-sdk-cli-inputs-'), 'plugin');
        await expect(runPluginCli(['create', '--id', 'or3.example', '--dir', directory]))
            .rejects.toThrow('Missing required --sdk-source');
        expect(() => createV2Package({ pluginId: 'or3.example', directory, sdkSource: resolve(directory, 'missing.tgz') }))
            .toThrow('SDK source does not exist');
        createV2Package({ pluginId: 'or3.example', directory });
        await expect(runPluginCli(['pack', directory])).rejects.toThrow('Missing build output');
    });

    it('creates a portable starter that is conformant with zero findings', async () => {
        const directory = createPortable('or3-sdk-cli-create-');
        const report = await validateV2Package(directory);
        expect(report.result.status).toBe('conformant');
        expect(report.result.issues).toEqual([]);
        expect(report.exitCode).toBe(0);

        const manifest = JSON.parse(
            readFileSync(resolve(directory, 'or3.manifest.json'), 'utf8')
        ) as { id: string; trust: string; features: { required: string[] } };
        expect(manifest.id).toBe('or3.demo-portable');
        expect(manifest.trust).toBe('isolated-client');
        expect(manifest.features.required).toContain('or3-portable-client-v1');
        const scripts = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
        expect(scripts.scripts.dev).toBe('or3-plugin dev .');
        const ignored = readFileSync(resolve(directory, '.gitignore'), 'utf8');
        for (const path of ['node_modules/', 'dist/', '.or3-pack/', '.or3-dev/']) {
            expect(ignored).toContain(path);
        }
    });

    it('preserves quoted display names in generated modules and settings', () => {
        const directory = tempDir('or3-sdk-cli-name-');
        const name = `Sam's "Tools" $& More`;
        createV2Package({ pluginId: 'or3.tools', directory, name });
        for (const file of ['client.mjs', '.authoring/profile.config.mjs']) {
            expect(readFileSync(resolve(directory, file), 'utf8')).toContain(`name: ${JSON.stringify(name)}`);
        }
        const schema = JSON.parse(readFileSync(resolve(directory, 'settings.schema.json'), 'utf8'));
        expect(schema.title).toBe(`${name} Settings`);
    });

    it('links an existing host locally and rejects missing or incompatible hosts', () => {
        const directory = createPortable('or3-sdk-cli-dev-');
        expect(() => resolveDevHost(directory)).toThrow('No OR3 host is linked');
        expect(resolveDevHost(directory, repoRoot)).toBe(repoRoot);
        expect(resolveDevHost(directory)).toBe(repoRoot);
        const link = readFileSync(resolve(directory, '.or3-dev', 'host.json'), 'utf8');
        expect(link).toContain(repoRoot);
        const other = tempDir('or3-sdk-cli-nothost-');
        writeFileSync(resolve(other, 'package.json'), '{"name":"other","scripts":{}}');
        expect(() => resolveDevHost(directory, other)).toThrow('does not support plugin development');
        expect(resolveDevHost(directory)).toBe(repoRoot);
    });

    it('leaves existing project files intact when scaffolding would overwrite them', () => {
        const directory = tempDir('or3-sdk-cli-existing-');
        const packagePath = resolve(directory, 'package.json');
        const original = '{"name":"my-project"}';
        writeFileSync(packagePath, original);
        expect(() => createV2Package({ pluginId: 'or3.example', directory }))
            .toThrow(/overwrite.*package\.json/);
        expect(readFileSync(packagePath, 'utf8')).toBe(original);
        expect(() => readFileSync(resolve(directory, 'or3.manifest.json'))).toThrow(/ENOENT/);
    });

    it('ships a portable-v1 authoring generator that matches the committed descriptors', () => {
        const templateRoot = resolve(repoRoot, 'packages/plugin-sdk/templates/portable-v1');
        const { files } = buildPortableTemplateArtifacts() as {
            files: Record<string, string>;
        };
        for (const [name, contents] of Object.entries(files)) {
            expect(readFileSync(resolve(templateRoot, name), 'utf8')).toBe(contents);
        }
        // Scaffolding rewrites the hidden generator with the new identity so
        // `profile:check` keeps working in the generated package.
        const directory = createPortable('or3-sdk-cli-authoring-');
        const config = readFileSync(
            resolve(directory, '.authoring/profile.config.mjs'),
            'utf8'
        );
        expect(config).toContain("id: 'or3.demo-portable'");
        expect(config).not.toContain('or3.example-plugin');
    });

    it('agrees with the host reviewer, including a multiline private import', async () => {
        const directory = createPortable('or3-sdk-cli-parity-');
        writeFileSync(
            resolve(directory, 'client.mjs'),
            "import {\n  x\n} from '~/private';\nexport default x;\n"
        );
        const sdk = await checkV2PackageConformance(directory);
        const host = await hostCheckV2PackageConformance(directory, { repoRoot });
        expect(sdk.status).toBe('nonconformant');
        expect(host.status).toBe('nonconformant');
        expect(sdk.issues.map((issue) => issue.code)).toContain('private-host-import');
        expect(sdk.issues).toEqual(host.issues);
    });

    it('skips non-shipped test and authoring files in the import scan', async () => {
        const directory = createPortable('or3-sdk-cli-scan-');
        writeFileSync(
            resolve(directory, 'client.test.mjs'),
            "import { createPluginTestHost } from '@or3/plugin-sdk/testing';\nexport default createPluginTestHost;\n"
        );
        mkdirSync(resolve(directory, '.authoring'), { recursive: true });
        writeFileSync(
            resolve(directory, '.authoring', 'profile.mjs'),
            "import { defineOr3PortableProfile } from '@or3/plugin-sdk/profile';\nexport default defineOr3PortableProfile;\n"
        );
        const sdk = await checkV2PackageConformance(directory);
        const host = await hostCheckV2PackageConformance(directory, { repoRoot });
        expect(sdk.status).toBe('conformant');
        expect(host.status).toBe('conformant');
    });

    it('build and pack produce a stable digest and byte-identical archives', async () => {
        const directory = createPortable('or3-sdk-cli-pack-');
        const output = tempDir('or3-sdk-cli-pack-out-');
        const first = await packV2Package(directory, {
            outputDirectory: resolve(output, 'pack-a'),
            archivePath: resolve(output, 'a.zip'),
        });
        const second = await packV2Package(directory, {
            outputDirectory: resolve(output, 'pack-b'),
            archivePath: resolve(output, 'b.zip'),
        });
        expect(first.verification.digest).toBe(second.verification.digest);
        expect(
            readFileSync(resolve(output, 'a.zip')).equals(
                readFileSync(resolve(output, 'b.zip'))
            )
        ).toBe(true);

        // `build` bundles the entry (Bun in production, injected here), so its
        // tree is self-contained and legitimately differs from the source pack.
        const bundler = {
            async build() {
                return {
                    success: true,
                    outputs: [
                        {
                            text: async () =>
                                'const ready = true;\nexport { ready };\nexport default ready;\n',
                        },
                    ],
                    logs: [],
                };
            },
        };
        const build = await buildV2Package(directory, {
            buildDirectory: resolve(output, 'dist-build'),
            packDirectory: resolve(output, 'pack-build'),
            bundler,
        });
        const rebuilt = await buildV2Package(directory, {
            buildDirectory: resolve(output, 'dist-build-2'),
            packDirectory: resolve(output, 'pack-build-2'),
            bundler,
        });
        expect(build.pack.verification.digest).toBe(rebuilt.pack.verification.digest);
        expect(
            readFileSync(resolve(output, 'dist-build', 'client.mjs'), 'utf8')
        ).not.toContain("from '@or3/plugin-sdk'");
    });

    it('refuses to build a bare entry without a bundler', async () => {
        const directory = createPortable('or3-sdk-cli-nobundler-');
        const output = tempDir('or3-sdk-cli-nobundler-out-');
        await expect(
            buildV2Package(directory, {
                buildDirectory: resolve(output, 'dist-none'),
                packDirectory: resolve(output, 'pack-none'),
            })
        ).rejects.toThrow(/Bun/);
    });

    it('reports the source location when Bun rejects a syntax error', async () => {
        const directory = createPortable('or3-sdk-cli-syntax-');
        await expect(buildV2Package(directory, {
            buildDirectory: resolve(tempDir('or3-sdk-cli-syntax-out-'), 'dist'),
            bundler: {
                async build() {
                    throw { errors: [{ message: 'Unexpected ;', position: {
                        file: resolve(directory, 'client.mjs'), line: 2, column: 16,
                        lineText: 'const broken = ;',
                    } }] };
                },
            },
        })).rejects.toThrow(/client\.mjs:2:16 Unexpected ; const broken = ;/);
    });

    it('repacking to the same archive destination is byte-identical and never nests the archive', async () => {
        const directory = createPortable('or3-sdk-cli-pack-stable-');
        const archive = resolve(directory, 'plugin.or3pkg');
        const first = await packV2Package(directory, { archivePath: archive });
        const firstBytes = readFileSync(archive);
        const second = await packV2Package(directory, { archivePath: archive });
        const secondBytes = readFileSync(archive);

        expect(second.verification.digest).toBe(first.verification.digest);
        expect(secondBytes.equals(firstBytes)).toBe(true);

        const isTransport = (file: string): boolean =>
            file.endsWith('.or3pkg') || file.endsWith('.zip');
        expect(first.files.some(isTransport)).toBe(false);
        expect(second.files.some(isTransport)).toBe(false);
        expect(first.files).toEqual(second.files);
    });

    it.each(['.', 'dist'])('preserves package files when --out %s contains the pack input', async (out) => {
        const root = tempDir('or3-sdk-cli-pack-overlap-');
        const dist = resolve(root, 'dist');
        mkdirSync(dist);
        writeFileSync(resolve(root, 'client.ts'), 'export default 1;');
        writeFileSync(resolve(dist, 'or3.manifest.json'), '{}');

        await expect(runPluginCli(['pack', root, '--out', resolve(root, out)]))
            .rejects.toThrow(/output directory.*contains the source/i);
        expect(readFileSync(resolve(root, 'client.ts'), 'utf8')).toBe('export default 1;');
        expect(readFileSync(resolve(dist, 'or3.manifest.json'), 'utf8')).toBe('{}');
    });

    it('refuses an archive destination inside the pack tree', async () => {
        const directory = createPortable('or3-sdk-cli-pack-inside-');
        const packRoot = resolve(directory, '.or3-pack');
        await expect(
            packV2Package(directory, {
                archivePath: resolve(packRoot, 'plugin.or3pkg'),
            })
        ).rejects.toThrow(/inside the pack tree/);
    });

    it('does not offer state initialization for a version the package cannot read', async () => {
        const directory = createPortable('or3-sdk-cli-unreadable-');
        const path = resolve(directory, 'or3.manifest.json');
        const manifest = JSON.parse(readFileSync(path, 'utf8'));
        manifest.stateCompatibility = { version: 1, reads: { minimum: 2, maximum: 3 }, rollback: 'safe' };
        writeFileSync(path, JSON.stringify(manifest));

        const inspected = await inspectV2Package(directory);
        expect(inspected.statePreflight).toBeNull();
        expect(inspected.conformanceStatus).toBe('nonconformant');
    });

    it('inspect reads a root and an archive with the same digest and no findings', async () => {
        const directory = createPortable('or3-sdk-cli-inspect-');
        const output = tempDir('or3-sdk-cli-inspect-out-');
        const archive = resolve(output, 'package.or3pkg');
        await packV2Package(directory, {
            outputDirectory: resolve(output, 'pack-out'),
            archivePath: archive,
        });

        const fromRoot = await inspectV2Package(directory);
        const fromArchive = await inspectV2Package(archive);
        expect(fromRoot.conformanceStatus).toBe('conformant');
        expect(fromRoot.importedPluginCode).toBe(false);
        expect(fromRoot.trust).toBe('isolated-client');
        expect(fromRoot.statePreflight).toMatchObject({
            status: 'eligible',
            code: 'state-initialization',
            operation: 'install',
            storedStateVersion: null,
            mutatesState: false,
        });
        expect(fromArchive.digest).toBe(fromRoot.digest);
        expect(fromArchive.manifestDigest).toBe(fromRoot.manifestDigest);
        expect(fromArchive.statePreflight).toMatchObject({
            status: 'eligible',
            code: 'state-initialization',
        });

        const read = await readPackageZip(readFileSync(archive));
        expect(read.digest).toBe(fromRoot.digest);
    });

    it('reports a missing first-action sample when inspecting a shipped archive', async () => {
        const { packRoot: directory } = await packV2Package(createPortable('or3-sdk-cli-missing-sample-'));
        const path = resolve(directory, 'or3.setup.json');
        const setup = JSON.parse(readFileSync(path, 'utf8'));
        setup.firstAction.samplePath = 'fixtures/missing.md';
        writeFileSync(path, JSON.stringify(setup));
        const archive = resolve(tempDir('or3-sdk-cli-missing-output-'), 'package.or3pkg');
        writeFileSync(archive, await writeDeterministicPackageZip(directory));

        expect((await inspectV2Package(archive)).conformanceStatus).toBe('nonconformant');
    });

    it('inspects an archive by the digest of the artifact it verified', async () => {
        const directory = createPortable('or3-sdk-cli-archive-identity-');
        writeFileSync(resolve(directory, 'client.test.mjs'), 'export default 1;\n');
        mkdirSync(resolve(directory, 'empty-dir'), { recursive: true });

        const sourceDigest = (await verifyPackageTree(directory)).digest;
        const archiveA = await writeDeterministicPackageZip(directory);
        const pathA = resolve(tempDir('or3-sdk-cli-archive-a-'), 'a.or3pkg');
        writeFileSync(pathA, archiveA);
        const inspectedA = await inspectV2Package(pathA);
        expect(inspectedA.digest).toBe(sourceDigest);
        expect(inspectedA.moduleGraph).toContainEqual({ file: 'client.test.mjs', imports: [] });
        const source = await inspectV2Package(directory);
        expect(source.moduleGraph.map((entry) => entry.file)).not.toContain('client.test.mjs');
        expect((await readPackageZip(archiveA)).digest).toBe(inspectedA.digest);

        // A second archive differing only in a non-shipped test file must not
        // collapse to the same digest as the first.
        writeFileSync(resolve(directory, 'client.test.mjs'), 'export default 2;\n');
        const archiveB = await writeDeterministicPackageZip(directory);
        const pathB = resolve(tempDir('or3-sdk-cli-archive-b-'), 'b.or3pkg');
        writeFileSync(pathB, archiveB);
        const inspectedB = await inspectV2Package(pathB);
        expect(inspectedB.digest).not.toBe(inspectedA.digest);
    });
});


describe('test runner exit status', () => {
    it('uses a Vitest JavaScript config when the package has no test script', () => {
        const directory = createPortable('or3-sdk-vitest-');
        writeFileSync(resolve(directory, 'package.json'), '{}');
        writeFileSync(resolve(directory, 'vitest.config.js'), 'export default {};');
        const runner = vi.fn(() => ({ status: 0 })) as never;
        expect(testV2Package(directory, { runner, args: ['client'] }).command)
            .toEqual(['bun', 'x', 'vitest', 'run', 'client']);
    });

    it.each([
        { status: null, signal: 'SIGTERM', message: 'terminated by SIGTERM' },
        { status: null, signal: null, error: new Error('spawn failed'), message: 'failed to start: spawn failed' },
    ])('rejects an abnormal runner exit: $message', (result) => {
        const runner = vi.fn(() => result) as never;
        expect(() => testV2Package(createPortable('or3-sdk-exit-'), { runner })).toThrow(result.message);
    });
    it.each([0, 7, null])('only accepts an explicit zero exit (%s)', (status) => {
        const runner = vi.fn(() => ({ status, signal: null })) as never;
        expect(testV2Package(createPortable('or3-sdk-exit-'), { runner }).exitCode).toBe(status ?? 1);
    });
});
