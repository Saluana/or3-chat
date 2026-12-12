import { execFileSync } from 'node:child_process';
import {
    appendFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    createV2Candidate,
    probeGitSourceControl,
    qualifyCandidateDirectory,
    verifyCandidateDirectory,
} from '../candidate';
import { buildV2Package } from '../cli/build';
import { createV2Package } from '../cli/create';
import { runPluginCli } from '../cli/index';
import { isSpdxExpression } from '../cli/license';
import { checkMarketplace } from '../cli/marketplace-check';
import { assertBundledInput, containsCredentials, isSecretFile } from '../cli/source-inputs';
import { vendorSdk } from '../cli/vendor-sdk';

const temp: string[] = [];
afterEach(() => {
    for (const path of temp.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
    const base = mkdtempSync(join(tmpdir(), 'sdk-preflight-'));
    temp.push(base);
    const root = join(base, 'plugin');
    const archive = join(base, 'sdk.tgz');
    writeFileSync(archive, 'fixture bytes');
    createV2Package({ pluginId: 'or3.fixture', directory: root });
    writeFileSync(join(root, 'client.mjs'), 'export const fixture = true;');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    const commit = () => {
        git('init', '-q');
        git('add', '.');
        git(
            '-c',
            'user.name=SDK Test',
            '-c',
            'user.email=sdk@example.invalid',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-qm',
            'fixture'
        );
    };
    return { root, base, archive, commit };
}

describe('marketplace preflight', () => {
    it('keeps invalid import specifiers out of shared diagnostics while identifying the module', async () => {
        const { root, commit } = fixture();
        const specifiers = ['internal-module?ticket=private-value', '~/users/private-project/settings'];
        writeFileSync(join(root, 'client.mjs'), specifiers.map((name) => `import '${name}';`).join('\n'));
        commit();
        const report = await checkMarketplace(root);
        for (const name of specifiers) expect(JSON.stringify(report)).not.toContain(name);
        for (const code of ['unresolved-bare-import', 'private-host-import']) {
            expect(report.issues).toContainEqual({
                code,
                file: 'client.mjs',
                message: expect.stringContaining('or3-plugin validate .'),
            });
        }
    });

    it('does not report credentials embedded in paths', async () => {
        const { root, commit } = fixture();
        const token = 'ghp_' + 'B'.repeat(34);
        writeFileSync(join(root, token + '.ts'), 'export const foo = 1;');
        commit();
        const report = await checkMarketplace(root);
        expect(JSON.stringify(report)).not.toContain(token);
        expect(report.sourceFiles).toContainEqual(expect.objectContaining({ path: '[credential removed]' }));
    });

    it('blocks common credential filenames while preserving source code and public keys', () => {
        for (const path of [
            '.envrc',
            '.dev.vars.local',
            'id_rsa',
            'id_ed25519',
            'id_ecdsa',
            'AuthKey.p8',
            'a.jks',
            'nested/service-account.json',
            'prod.env',
            '.npmrc',
            '.ssh/config',
            'creds.pem',
        ])
            expect(isSecretFile(path), path).toBe(true);
        for (const path of ['id_rsa.pub', 'bunfig.toml', 'secret-view.ts', 'src/credentials.vue']) {
            expect(isSecretFile(path), path).toBe(false);
        }
    });

    it('flags tracked registry credentials and embedded keys without printing their contents', async () => {
        const { root, commit } = fixture();
        const token = 'ghp_' + 'A'.repeat(34);
        writeFileSync(join(root, 'bunfig.toml'), '[install]\nregistry = { token = "my-registry-secret" }');
        writeFileSync(join(root, 'keys.ts'), 'export const key = "' + token + '";');
        commit();
        const report = await checkMarketplace(root);
        expect(
            report.issues
                .filter((issue) => issue.code === 'source-credential-content')
                .map((issue) => issue.file)
                .sort()
        ).toEqual(['bunfig.toml', 'keys.ts']);
        expect(JSON.stringify(report)).not.toContain(token);
        expect(JSON.stringify(report)).not.toContain('my-registry-secret');
        expect(
            containsCredentials('bunfig.toml', Buffer.from('registry = { token = "$REGISTRY_TOKEN" }'))
        ).toBe(false);
        expect(containsCredentials('client.ts', Buffer.from('const apiKey = process.env.API_KEY'))).toBe(
            false
        );
    });

    it('reports each missing item and leaves the license choice to the author', async () => {
        const { root, archive, commit } = fixture();
        const manifestPath = join(root, 'or3.manifest.json');
        const before = readFileSync(manifestPath, 'utf8');
        const report = await checkMarketplace(root);
        expect(report.status).toBe('blocked');
        expect(report.issues.map(({ code }) => code)).toEqual(
            expect.arrayContaining([
                'license-invalid',
                'license-file-invalid',
                'notices-invalid',
                'source-dirty',
                'sdk-source-not-portable',
            ])
        );
        expect(readFileSync(manifestPath, 'utf8')).toBe(before);
        expect(report.issues[0]?.message).toContain('baseManifest');
        expect(report.issues.find(({ code }) => code === 'sdk-source-not-portable')?.message).toContain(
            'vendor-sdk'
        );
        vendorSdk(root, archive);
        expect(
            (await checkMarketplace(root)).issues.find(({ code }) => code === 'sdk-source-not-portable')
                ?.message
        ).toContain('lockfile');
        writeFileSync(join(root, 'bun.lock'), 'fixture lockfile');
        writeFileSync(
            manifestPath,
            JSON.stringify({
                ...JSON.parse(before),
                license: 'LicenseRef-Example OR MIT',
            })
        );
        writeFileSync(join(root, 'LICENSE'), 'Fixture license');
        writeFileSync(join(root, 'THIRD_PARTY_NOTICES'), 'Fixture notices');
        commit();
        expect(await checkMarketplace(root)).toMatchObject({
            status: 'ready',
            issues: [],
        });
    });

    it('preserves the dependency range as a peer and vendors only the build SDK, including on repeat calls', async () => {
        const { root, archive, commit } = fixture();
        const path = join(root, 'package.json');
        const sdk = '@or3/plugin-sdk';
        writeFileSync(
            path,
            JSON.stringify({
                dependencies: { [sdk]: '^2.1.0', other: '1.0.0' },
                devDependencies: { tools: '2.0.0' },
                peerDependencies: { host: '3.0.0' },
            })
        );
        vendorSdk(root, archive);
        const updated = readFileSync(path, 'utf8');
        expect(JSON.parse(updated)).toEqual({
            dependencies: { other: '1.0.0' },
            devDependencies: {
                tools: '2.0.0',
                [sdk]: 'file:.vendor/or3-plugin-sdk.tgz',
            },
            peerDependencies: { host: '3.0.0', [sdk]: '^2.1.0' },
        });
        vendorSdk(root, archive);
        expect(readFileSync(path, 'utf8')).toBe(updated);
        commit();
        const report = await checkMarketplace(root);
        expect(
            report.issues.filter(
                ({ code }) => code.startsWith('sdk-range-') || code === 'sdk-dependency-missing'
            )
        ).toEqual([]);
    });

    it('recovers a local SDK dependency when the peer already states the compatibility range', () => {
        const { root, archive } = fixture();
        const path = join(root, 'package.json');
        const pkg = JSON.parse(readFileSync(path, 'utf8'));
        pkg.dependencies = { '@or3/plugin-sdk': 'file:/old/sdk.tgz' };
        writeFileSync(path, JSON.stringify(pkg));
        vendorSdk(root, archive);
        const result = JSON.parse(readFileSync(path, 'utf8'));
        expect(result.dependencies).toEqual({});
        expect(result.peerDependencies).toEqual(pkg.peerDependencies);
        expect(result.peerDependenciesMeta).toEqual(pkg.peerDependenciesMeta);
        expect(result.devDependencies['@or3/plugin-sdk']).toBe('file:.vendor/or3-plugin-sdk.tgz');
    });

    it.each([
        ['^2.1.0', '^2.0.0', /different.*ranges/],
        ['file:local.tgz', undefined, /SemVer range/],
        ['workspace:^1.0.0', '^2.0.0', /different.*ranges/],
        [undefined, ' ', /SemVer range/],
        [undefined, undefined, /SemVer range/],
        [undefined, 'file:local.tgz', /SemVer range/],
    ] as const)(
        'refuses ambiguous compatibility (%s, %s) before writing files',
        (dependency, peer, error) => {
            const { root, archive } = fixture();
            const path = join(root, 'package.json');
            const before = JSON.stringify({
                dependencies: { '@or3/plugin-sdk': dependency },
                peerDependencies: { '@or3/plugin-sdk': peer },
            });
            writeFileSync(path, before);
            expect(() => vendorSdk(root, archive)).toThrow(error);
            expect(readFileSync(path, 'utf8')).toBe(before);
            expect(existsSync(join(root, '.vendor'))).toBe(false);
        }
    );

    it('rejects a symlink as the SDK vendor destination', () => {
        const { root, archive, base } = fixture();
        symlinkSync(base, join(root, '.vendor'), 'dir');
        expect(() => vendorSdk(root, archive)).toThrow(/symlink/);
    });

    it('accepts bounded marketplace expressions and rejects malformed terms', () => {
        for (const value of [
            'LicenseRef-Private',
            '(Apache-2.0 OR MIT) AND GPL-2.0-only WITH Classpath-exception-2.0',
        ]) {
            expect(isSpdxExpression(value)).toBe(true);
        }
        for (const value of [
            '',
            '(MIT',
            'OR MIT',
            'MIT AND',
            'MIT Apache-2.0',
            'MIT WITH OR',
            'MIT\nOR BSD',
            'x'.repeat(129),
        ]) {
            expect(isSpdxExpression(value)).toBe(false);
        }
    });
});

describe('Git release inputs', () => {
    it('keeps source files and nested directories named like output, and warns about sensitive code names', async () => {
        const { root, base, commit } = fixture();
        const paths = [
            'pack-utils.ts',
            'dist-utils.ts',
            'src/pack-utils.ts',
            'src/dist-utils.ts',
            'src/pack-tools/main.js',
            'src/dist-tools/main.js',
            'src/secret-view.ts',
            'src/credential.ts',
        ];
        for (const path of paths) {
            mkdirSync(join(root, path, '..'), { recursive: true });
            writeFileSync(join(root, path), 'export const topic = "local";');
        }
        commit();
        const candidate = await createV2Candidate(root, {
            outputDirectory: join(base, 'source-names'),
        });
        const verified = await verifyCandidateDirectory(candidate.candidateDirectory);
        for (const inventory of [verified.packageFiles, verified.sourceFiles]) {
            expect(inventory.map(({ path }) => path)).toEqual(expect.arrayContaining(paths));
        }
        const report = await checkMarketplace(root);
        expect(
            report.warnings.filter(({ code }) => code === 'source-sensitive-name').map(({ file }) => file)
        ).toEqual(['src/credential.ts', 'src/secret-view.ts']);
        expect(report.excludedFiles).toEqual([]);
    });

    it('distinguishes private metadata from tracked files omitted for actionable reasons', async () => {
        const { root, base, commit } = fixture();
        for (const path of [
            'pack-old/output.js',
            'dist-stage/asset.png',
            '.or3/listing.json',
            'credentials.json',
            'ignored.txt',
            'LICENSE',
        ]) {
            mkdirSync(join(root, path, '..'), { recursive: true });
            writeFileSync(join(root, path), 'fixture');
        }
        symlinkSync('client.mjs', join(root, 'alias.js'));
        commit();
        appendFileSync(join(root, '.gitignore'), 'ignored.txt\nLICENSE\n');
        commit();
        const report = await checkMarketplace(root);
        expect(report.issues).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    code: 'source-generated',
                    file: 'pack-old/output.js',
                }),
                expect.objectContaining({
                    code: 'source-generated',
                    file: 'dist-stage/asset.png',
                }),
                expect.objectContaining({
                    code: 'source-ignored',
                    file: 'ignored.txt',
                }),
                expect.objectContaining({ code: 'source-ignored', file: 'LICENSE' }),
                expect.objectContaining({ code: 'source-symlink', file: 'alias.js' }),
                expect.objectContaining({
                    code: 'source-credential',
                    file: 'credentials.json',
                }),
            ])
        );
        expect(
            report.issues.some(({ file, message }) => file === 'LICENSE' && message.includes('Add and track'))
        ).toBe(false);
        expect(report.issues.some(({ file }) => file === '.or3/listing.json')).toBe(false);
        expect(report.warnings).toContainEqual(
            expect.objectContaining({
                code: 'source-local-metadata',
                file: '.or3/listing.json',
            })
        );
        const candidate = await createV2Candidate(root, {
            outputDirectory: join(base, 'omitted'),
        });
        const verified = await verifyCandidateDirectory(candidate.candidateDirectory);
        for (const inventory of [verified.packageFiles, verified.sourceFiles]) {
            for (const path of [
                '.or3/listing.json',
                'alias.js',
                'pack-old/output.js',
                'dist-stage/asset.png',
                'credentials.json',
                'ignored.txt',
                'LICENSE',
            ]) {
                expect(report.excludedFiles).toContain(path);
                expect(inventory).not.toContainEqual(expect.objectContaining({ path }));
            }
        }
    });

    it('packs the full generated tree even with stale tracked dist files and supports explicit local inputs', async () => {
        const { root, commit } = fixture();
        mkdirSync(join(root, 'dist'));
        cpSync(join(root, 'or3.manifest.json'), join(root, 'dist/or3.manifest.json'));
        appendFileSync(join(root, '.gitignore'), 'local.txt\n');
        execFileSync('git', ['init', '-q'], { cwd: root });
        execFileSync('git', ['add', '-f', 'dist/or3.manifest.json'], { cwd: root });
        commit();
        writeFileSync(join(root, 'local.txt'), 'never include this');
        writeFileSync(join(root, 'new.txt'), 'development only');
        const built = await buildV2Package(root);
        expect(built.pack.files).toContain('client.mjs');
        expect(built.pack.files).not.toContain('new.txt');
        const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        try {
            expect(await runPluginCli(['validate', root, '--development'])).toBe(0);
            expect(await runPluginCli(['build', root, '--development'])).toBe(0);
            expect(await runPluginCli(['pack', root])).toBe(0);
            const packed = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
            expect(packed.files).toEqual(expect.arrayContaining(['client.mjs', 'new.txt']));
            expect(packed.files).not.toContain('local.txt');
        } finally {
            stdout.mockRestore();
        }
    });

    it('rejects outside imports and symlinks while allowing hoisted dependencies', () => {
        const { base, root } = fixture();
        const inputs = new Set(['link.js', '.or3/listing.json']);
        const outside = join(base, 'outside.js');
        writeFileSync(outside, 'export default 42;');
        symlinkSync(outside, join(root, 'link.js'));
        mkdirSync(join(root, '.or3'));
        writeFileSync(join(root, '.or3/listing.json'), '{}');
        for (const path of [outside, join(root, 'link.js'), join(root, '.or3/listing.json')]) {
            expect(() => assertBundledInput(root, path, inputs)).toThrow(/excluded/);
        }
        mkdirSync(join(base, 'node_modules'));
        const dep = join(base, 'node_modules/fixture.js');
        writeFileSync(dep, 'export default 42;');
        expect(() => assertBundledInput(root, dep, inputs)).not.toThrow();
    });

    it('supports local builds before the first commit and leaves ignored notes out', async () => {
        const { root } = fixture();
        execFileSync('git', ['init', '-q'], { cwd: root });
        appendFileSync(join(root, '.gitignore'), 'private.txt\n');
        writeFileSync(join(root, 'private.txt'), 'private');
        const build = await buildV2Package(root);
        expect(build.files).toContain('client.mjs');
        expect(build.files).not.toContain('private.txt');
        await expect(
            createV2Candidate(root, {
                outputDirectory: join(root, '.or3-dev', 'draft'),
            })
        ).rejects.toThrow(/Track the plugin files/);
    });

    it('omits ignored and untracked files from both ZIPs and includes new files only in dirty previews', async () => {
        const { root, base, commit } = fixture();
        appendFileSync(join(root, '.gitignore'), 'local-notes.txt\n');
        writeFileSync(join(root, 'local-notes.txt'), 'private notes');
        writeFileSync(join(root, '.npmrc'), 'private config');
        writeFileSync(join(root, 'test.key'), 'private key');
        mkdirSync(join(root, '.or3'));
        writeFileSync(join(root, '.or3/listing.json'), 'private listing draft');
        commit();
        const output = join(base, 'frozen');
        const first = await createV2Candidate(root, { outputDirectory: output });
        expect(first.receipt.source.dirty).toBe(false);
        expect(first.excludedFiles).toContain('local-notes.txt');
        await qualifyCandidateDirectory(root, output);
        writeFileSync(join(root, 'new-module.mjs'), 'export default true');
        const second = await createV2Candidate(root, {
            outputDirectory: join(base, 'second'),
        });
        expect(second.receipt.archiveSha256).toBe(first.receipt.archiveSha256);
        expect(second.receipt.sourceSha256).toBe(first.receipt.sourceSha256);
        const frozen = await verifyCandidateDirectory(second.candidateDirectory);
        for (const inventory of [frozen.packageFiles, frozen.sourceFiles]) {
            for (const path of [
                'new-module.mjs',
                'local-notes.txt',
                '.npmrc',
                'test.key',
                '.or3/listing.json',
            ]) {
                expect(inventory).not.toContainEqual(expect.objectContaining({ path }));
            }
        }
        const dev = await createV2Candidate(root, {
            outputDirectory: join(base, 'dev'),
            development: true,
            probeSourceControl: () => ({ revision: 'abc123', dirty: false }),
        });
        expect(dev.receipt.source.dirty).toBe(true);
        const preview = await verifyCandidateDirectory(dev.candidateDirectory);
        for (const inventory of [preview.packageFiles, preview.sourceFiles]) {
            expect(inventory).toContainEqual(expect.objectContaining({ path: 'new-module.mjs' }));
            expect(inventory).not.toContainEqual(expect.objectContaining({ path: 'local-notes.txt' }));
        }
        await expect(qualifyCandidateDirectory(root, dev.candidateDirectory)).rejects.toThrow(/dirty/);
    });

    it('rejects a previously frozen source with ignored files even when the revision matches', async () => {
        const { root, base, commit } = fixture();
        appendFileSync(join(root, '.gitignore'), 'local-notes.txt\n');
        commit();
        const legacy = join(base, 'legacy');
        cpSync(root, legacy, {
            recursive: true,
            filter: (path) => path !== join(root, '.git'),
        });
        writeFileSync(join(legacy, 'local-notes.txt'), 'private');
        const candidate = await createV2Candidate(legacy, {
            outputDirectory: join(base, 'frozen'),
            probeSourceControl: () => probeGitSourceControl(root),
        });
        await expect(qualifyCandidateDirectory(root, candidate.candidateDirectory)).rejects.toThrow(
            /tracked files/
        );
    });
});
