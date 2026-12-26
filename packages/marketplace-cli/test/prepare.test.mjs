import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createV2Package } from '../../plugin-sdk/src/cli/create.ts';
import { buildProvenanceSha256 } from '../../plugin-sdk/src/candidate.ts';
import { encodeFileZip, readFileZipEntries } from '../../plugin-sdk/src/cli/archive.ts';
import { inspectProject, prepareCandidate } from '../src/prepare.mjs';

const sha = bytes => 'sha256-' + createHash('sha256').update(bytes).digest('hex');
const zip = entries => encodeFileZip(Object.entries(entries).map(([path, data]) => ({ path, bytes: Buffer.from(data) })));
const json = async path => JSON.parse(await readFile(path, 'utf8'));

async function fixture(t, { trusted = false, complete = true, server = false } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'or3-cli-prepare-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = join(dir, 'project');
    createV2Package({ pluginId: 'author.example', directory: root, template: trusted ? 'minimal-v2' : 'portable-v1' });
    const write = (path, value) => writeFile(join(root, path), value);
    const manifest = await json(join(root, 'or3.manifest.json'));
    if (server) manifest.runtime = { server: { routes: [{ method: 'GET', path: 'info', handler: 'info.mjs' }] } };
    await write('client.mjs', 'export const example = true;');
    // A file dependency exercises frozen installation without a registry.
    await mkdir(join(root, '.vendor'));
    await write('.vendor/package.json', JSON.stringify({ name: 'fixture', version: '1.0.0' }));
    await write('package.json', JSON.stringify({
        name: 'example', devDependencies: { fixture: 'file:./.vendor' },
        peerDependencies: { '@or3/plugin-sdk': '^2.0.0' },
        peerDependenciesMeta: { '@or3/plugin-sdk': { optional: true } },
    }));
    await write('.gitignore', 'node_modules/\nlocal-note.txt\n');
    await write('local-note.txt', 'Never ship me.');
    if (complete) {
        manifest.license = 'MIT';
        await write('LICENSE', 'Fixture terms for this test only.');
        await write('THIRD_PARTY_NOTICES', 'Fixture notices.');
        if (!trusted) execFileSync('bun', ['install', '--ignore-scripts', '--no-progress'], { cwd: root, stdio: 'pipe' });
    }
    await write('or3.manifest.json', JSON.stringify(manifest));
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=author@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    return { root, dir, manifest, write };
}

test('GitHub preflight shares update eligibility rules, includes empty files and detects checkout filters', async t => {
    const { root, write } = await fixture(t);
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    const commit = () => {
        git('add', '.');
        git('-c', 'user.name=Fixture', '-c', 'user.email=author@example.invalid', '-c', 'commit.gpgsign=false',
            'commit', '-qm', 'preflight');
    };
    const check = () => inspectProject(root, { github: true });
    const devDependencies = { '@or3/plugin-sdk': '2.2.0' };
    const peerDependencies = { '@or3/plugin-sdk': '^2.0.0' };
    await write('package.json', JSON.stringify({ devDependencies, peerDependencies, scripts: { build: 'or3-plugin build .' } }));
    await write('.gitkeep', '');
    commit();
    assert.deepEqual((await check()).issues, []);
    await write('package.json', JSON.stringify({
        workspaces: ['packages/*'], dependencies: { alias: 'npm:other@1' },
        devDependencies: { '@or3/plugin-sdk': '^2.2.0' }, scripts: { prepare: 'never-print-this-command' },
    }));
    await write('bun.lockb', 'also present');
    commit();
    const issues = (await check()).issues;
    for (const code of ['github-workspace', 'github-dependency', 'github-sdk-pin', 'github-build-scripts', 'github-lockfiles']) {
        assert(issues.some(item => item.code === code), code);
    }
    assert(!JSON.stringify(issues).includes('never-print-this-command'));
    await rm(join(root, 'bun.lockb'));
    await write('package.json', JSON.stringify({ devDependencies, peerDependencies }));
    await write('.gitattributes', 'client.mjs text eol=crlf\n');
    await write('client.mjs', 'export const example = true;\r\n');
    commit();
    assert.equal(git('status', '--porcelain').toString(), '');
    const mismatch = await check();
    assert.deepEqual(mismatch.issues.map(item => [item.code, item.file]), [['github-blob-mismatch', 'client.mjs']]);
    assert.match(mismatch.issues[0].message, /\.gitattributes/);
    assert.equal((await inspectProject(root)).status, 'ready');
});

test('offline check reports missing author decisions and the lockfile together', async t => {
    const { root } = await fixture(t, { complete: false });
    const report = await inspectProject(root);
    assert.equal(report.status, 'blocked');
    for (const code of ['license-invalid', 'license-file-invalid', 'notices-invalid', 'lockfile-missing']) {
        assert(report.issues.some(issue => issue.code === code), code);
    }
    assert.equal((await json(join(root, 'or3.manifest.json'))).license, undefined);
    await assert.rejects(prepareCandidate({ root, report }), { code: 'rebuild-required' });
});

test('bundling diagnostics keep actionable locations without source excerpts, tokens or absolute paths', async t => {
    const { root, write } = await fixture(t);
    await write('client.mjs', 'import "vue"; import "./missing-or3_at_privateFixture"; // sourceMarker /Users/private/project\n');
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=author@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '-qam', 'broken import'], { cwd: root, stdio: 'pipe' });
    const report = await inspectProject(root);
    assert.deepEqual(report.issues, []);
    await assert.rejects(prepareCandidate({ root, report }), error => {
        assert.equal(error.code, 'rebuild-required');
        assert.match(error.message, /client\.mjs:1:\d+/);
        assert.match(error.message, /Could not resolve an import/);
        assert.match(error.message, /bun install/);
        assert.doesNotMatch(error.message, /missing-or3|or3_at_|privateFixture|sourceMarker|[\/\\\n]/);
        assert(error.message.length < 256);
        return true;
    });
});

test('builds, qualifies and freezes the exact portable archives, then reuses them without mutation', async t => {
    const { root, dir, manifest, write } = await fixture(t);
    const report = await inspectProject(root);
    assert.deepEqual(report.issues, []);
    assert.deepEqual(report.requestedGrants, manifest.requestedGrants);
    const outputDirectory = join(dir, 'candidate');
    const candidate = await prepareCandidate({ root, report, outputDirectory });
    assert.deepEqual((await readdir(outputDirectory)).sort(), ['package.zip', 'receipt.json', 'source.zip']);
    assert.equal(candidate.archiveSha256, sha(candidate.packageBytes));
    assert.equal(candidate.sourceArchiveSha256, sha(candidate.sourceBytes));
    assert.equal(candidate.receipt.source.revision, report.source.revision);
    assert.equal(candidate.receipt.build.command.includes(dir), false);
    for (const kind of ['package', 'source']) {
        const bytes = candidate[kind + 'Bytes'];
        const inventory = candidate[kind + 'Files'];
        const entries = await readFileZipEntries(bytes);
        assert.deepEqual(inventory, entries.map(({ path, bytes }) => ({ path, bytes: bytes.length })));
        assert.equal(inventory.some(({ path }) => path === 'local-note.txt'), false);
        assert.deepEqual(bytes, await readFile(join(outputDirectory, kind + '.zip')));
    }
    const reused = await prepareCandidate({ root, report, candidateDirectory: outputDirectory });
    assert.deepEqual(reused.receipt, candidate.receipt);
    await assert.rejects(prepareCandidate({ root, report, outputDirectory }), { code: 'candidate-exists' });
    assert.deepEqual(await json(join(outputDirectory, 'receipt.json')), candidate.receipt);
    const receipt = structuredClone(candidate.receipt);
    receipt.build.command = 'or3-plugin candidate /Users/private/work --out /tmp/candidate';
    receipt.buildProvenanceSha256 = buildProvenanceSha256(receipt.source, receipt.build);
    const receiptPath = join(outputDirectory, 'receipt.json');
    await writeFile(receiptPath, JSON.stringify(receipt));
    await assert.rejects(prepareCandidate({ root, report, candidateDirectory: outputDirectory }),
        error => error.code === 'rebuild-required' && /relative paths/.test(error.message) && !error.message.includes('/Users/private'));
    receipt.build.command = 'or3-plugin candidate . --token ghp_' + 'sensitiveMarker'.repeat(3);
    receipt.buildProvenanceSha256 = buildProvenanceSha256(receipt.source, receipt.build);
    await writeFile(receiptPath, JSON.stringify(receipt));
    await assert.rejects(prepareCandidate({ root, report, candidateDirectory: outputDirectory }),
        error => error.code === 'rebuild-required' && /credentials/.test(error.message) && !error.message.includes('sensitiveMarker'));
    for (const change of [{ sdkArtifactSha256: 'sha256-' + '2'.repeat(64) }, { sdkVersion: '0.0.1' }]) {
        const modified = structuredClone(candidate.receipt);
        Object.assign(modified.build, change);
        modified.buildProvenanceSha256 = buildProvenanceSha256(modified.source, modified.build);
        await writeFile(receiptPath, JSON.stringify(modified));
        await assert.rejects(prepareCandidate({ root, report, candidateDirectory: outputDirectory }), /SDK/);
    }
    for (const field of ['manifestSha256', 'authoritySha256']) {
        await writeFile(receiptPath, JSON.stringify({ ...candidate.receipt, [field]: 'sha256-' + 'e'.repeat(64) }));
        await assert.rejects(prepareCandidate({ root, report, candidateDirectory: outputDirectory }), /manifest or permissions/);
    }
    await writeFile(receiptPath, '{"sensitiveMarker": malformed}');
    await assert.rejects(prepareCandidate({ root, report, candidateDirectory: outputDirectory }),
        error => error.code === 'rebuild-required' && !error.message.includes('sensitiveMarker'));
    await writeFile(receiptPath, JSON.stringify(candidate.receipt));
    await write('client.mjs', 'export const changed = true;');
    await assert.rejects(prepareCandidate({ root, report, candidateDirectory: outputDirectory }), { code: 'rebuild-required' });
    await write('client.mjs', 'export const example = true;');
    await writeFile(join(outputDirectory, 'source.zip'), zip({ 'extra.txt': 'wrong bytes' }));
    await assert.rejects(prepareCandidate({ root, report, candidateDirectory: outputDirectory }), { code: 'rebuild-required' });
});

test('trusted archives must be explicit and match the checkout, and their byte inventory is authoritative', async t => {
    const { root, dir, manifest } = await fixture(t, { trusted: true });
    const report = await inspectProject(root);
    assert.deepEqual(report.issues, []);
    const trustedPackagePath = join(dir, 'trusted.zip');
    const sourceArchivePath = join(dir, 'sources.zip');
    const options = { root, report, trustedPackagePath, sourceArchivePath };
    const pkg = (metadata, extra = {}) => zip({
        'or3.manifest.json': JSON.stringify(metadata), 'client.mjs': 'export default {}',
        LICENSE: 'Fixture terms', THIRD_PARTY_NOTICES: 'Fixture notices', ...extra,
    });
    await assert.rejects(prepareCandidate({ root, report }), { code: 'trusted-archives-required' });
    await writeFile(trustedPackagePath, pkg(manifest));
    await writeFile(sourceArchivePath, zip({ 'my-source.js': 'example' }));
    const valid = await prepareCandidate(options);
    assert.equal(valid.receipt, undefined);
    assert.deepEqual(valid.source, { provenance: 'unverified' });
    assert(valid.warnings.some(item => item.code === 'source-unverified'));
    await writeFile(sourceArchivePath, zip({ 'secret-view.ts': 'example' }));
    assert((await prepareCandidate(options)).warnings.some(item => item.code === 'source-sensitive-name'));
    await writeFile(sourceArchivePath, zip({ 'my-source.js': 'example' }));
    assert.deepEqual(valid.sourceFiles, [{ path: 'my-source.js', bytes: 7 }]);
    assert.equal(valid.archiveSha256, sha(await readFile(trustedPackagePath)));
    assert.equal(valid.sourceArchiveSha256, sha(await readFile(sourceArchivePath)));
    const rejected = error => error.code === 'rebuild-required' && /credential/.test(error.message) &&
        !error.message.includes('sensitiveMarker');
    for (const unsafe of [{ '.env': 'sensitiveMarker' }, { 'keys/id_rsa': 'sensitiveMarker' },
        { 'src.js': '-----BEGIN PRIVATE KEY----- sensitiveMarker' }]) {
        await writeFile(sourceArchivePath, zip(unsafe));
        await assert.rejects(prepareCandidate(options), rejected);
    }
    await writeFile(sourceArchivePath, zip({ 'my-source.js': 'example' }));
    await writeFile(trustedPackagePath, pkg(manifest, { '.dev.vars': 'sensitiveMarker' }));
    await assert.rejects(prepareCandidate(options), rejected);
    await writeFile(trustedPackagePath, pkg(manifest));
    const tar = execFileSync('git', ['archive', '--format=tar.gz', 'HEAD'], { cwd: root });
    await writeFile(sourceArchivePath, tar);
    const fromTar = await prepareCandidate(options);
    assert.equal(fromTar.sourceArchiveSha256, sha(tar));
    assert(fromTar.sourceFiles.some(({ path }) => path === 'or3.manifest.json'));
    assert(!fromTar.sourceFiles.some(({ path }) => path === 'local-note.txt'));
    for (const change of [{ id: 'author.other' }, { version: '0.1.1' }, { requestedGrants: [] }]) {
        await writeFile(trustedPackagePath, pkg({ ...manifest, ...change }));
        await assert.rejects(prepareCandidate(options), { code: 'rebuild-required' });
    }
    await writeFile(trustedPackagePath, pkg(manifest));
    const symlinkPath = join(dir, 'source-link.zip');
    await symlink(sourceArchivePath, symlinkPath);
    await assert.rejects(prepareCandidate({ ...options, sourceArchivePath: symlinkPath }), { code: 'rebuild-required' });
    await writeFile(sourceArchivePath, gzipSync(Buffer.alloc(512 * 40)));
    await assert.rejects(prepareCandidate(options), { code: 'rebuild-required' });
    await truncate(sourceArchivePath, 32 * 1024 * 1024 + 1);
    await assert.rejects(prepareCandidate(options), /32 MiB/);
});

test('a vendored SDK candidate qualifies in both CLI distributions, as does the checkout candidate',
    { timeout: 30_000 }, async t => {
        const { dir, root, write } = await fixture(t);
        const env = {
            PATH: process.env.PATH, HOME: dir, CI: 'true', npm_config_cache: join(dir, 'npm-cache'),
            BUN_INSTALL_CACHE_DIR: join(dir, 'bun-cache'), BUN_CONFIG_REGISTRY: 'http://127.0.0.1:1/',
            npm_config_update_notifier: 'false',
        };
        const run = (cwd, command, args) => {
            try {
                return execFileSync(command, args, { cwd, env, stdio: 'pipe', encoding: 'utf8', timeout: 15_000 });
            } catch (error) {
                assert.fail(command + ' failed: ' + error.stdout + error.stderr);
            }
        };
        const pack = cwd => {
            const [result] = JSON.parse(run(cwd, 'npm', ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', dir]));
            return join(dir, result.filename);
        };
        const sdk = resolve(import.meta.dirname, '../../plugin-sdk');
        const cli = resolve(import.meta.dirname, '..');
        // Pack the real SDK command and manifest in a disposable copy. Skip
        // declarations and unused entry points, which aren't build inputs.
        const tempSdk = join(dir, 'plugin-sdk');
        for (const path of ['bin', 'package.json', 'scripts', 'src', 'LICENSE', 'THIRD_PARTY_NOTICES']) {
            await cp(join(sdk, path), join(tempSdk, path), { recursive: true });
        }
        run(tempSdk, 'bun', ['build', 'src/cli/index.ts', '--root', 'src', '--outdir', 'dist',
            '--format', 'esm', '--target', 'node', '--packages', 'external']);
        run(tempSdk, 'node', ['scripts/publish-manifest.mjs', '--destination', dir]);
        const sdkVersion = (await json(join(tempSdk, 'package.json'))).version;
        await cp(join(dir, `or3-plugin-sdk-${sdkVersion}.tgz`), join(root, '.vendor/or3-plugin-sdk.tgz'));
        // A local Vue peer keeps the simple JS entry and its installation offline.
        await mkdir(join(root, '.vendor/vue'));
        await write('.vendor/vue/package.json', JSON.stringify({ name: 'vue', version: '3.5.48' }));
        await write('package.json', JSON.stringify({ ...await json(join(root, 'package.json')), overrides: { vue: 'file:./.vendor/vue' }, devDependencies: {
            '@or3/plugin-sdk': 'file:./.vendor/or3-plugin-sdk.tgz', vue: 'file:./.vendor/vue',
        } }));
        await write('secret-view.ts', 'export const label = "public";');
        run(root, 'bun', ['install', '--ignore-scripts', '--no-progress']);
        run(root, 'git', ['add', '.']);
        run(root, 'git', ['-c', 'user.name=Fixture', '-c', 'user.email=author@example.invalid',
            '-c', 'commit.gpgsign=false', 'commit', '-qm', 'vendor SDK']);
        const fromSdk = join(dir, 'candidate-from-sdk');
        run(root, join(root, 'node_modules/.bin/or3-plugin'), ['candidate', '.', '--out', fromSdk]);
        const fromCheckout = join(dir, 'candidate-from-checkout');
        const local = await prepareCandidate({ root, outputDirectory: fromCheckout });
        const receipt = await json(join(fromSdk, 'receipt.json'));
        assert.notEqual(receipt.build.sdkArtifactSha256, local.receipt.build.sdkArtifactSha256);
        assert.equal(receipt.archiveSha256, local.archiveSha256);
        assert.equal(receipt.sourceArchiveSha256, local.sourceArchiveSha256);
        // Build out-of-tree, avoiding a race with another test's dist folder.
        const tempCli = join(dir, 'cli', 'marketplace-cli');
        await mkdir(tempCli, { recursive: true });
        for (const path of ['bin', 'scripts', 'package.json']) {
            await cp(join(cli, path), join(tempCli, path), { recursive: true });
        }
        await symlink(sdk, join(dir, 'cli', 'plugin-sdk'), 'junction');
        await symlink(join(cli, 'src'), join(tempCli, 'src'), 'junction');
        run(tempCli, 'bun', ['scripts/build.mjs']);
        run(dir, 'tar', ['-xzf', pack(tempCli)]);
        for (const candidate of [fromSdk, fromCheckout]) {
            const args = ['check', '.', '--candidate', candidate, '--json'];
            const direct = JSON.parse(run(root, 'bun', ['--no-env-file', resolve(cli, '../../scripts/cli/marketplace-submit.mjs'), ...args]));
            const installed = JSON.parse(run(root, 'node', [join(dir, 'package/bin/or3-marketplace.cjs'), ...args]));
            for (const result of [direct, installed]) {
                assert.equal(result.exact, true);
                assert.equal(result.archiveSha256, receipt.archiveSha256);
                assert.equal(result.sourceArchiveSha256, receipt.sourceArchiveSha256);
                assert(result.warnings.some(issue => issue.code === 'source-sensitive-name'));
            }
        }
    });

test('server-only trusted packages fail clearly before an unsupported upload', async t => {
    const { root } = await fixture(t, { trusted: true, server: true });
    const report = await inspectProject(root);
    assert.equal(report.status, 'blocked');
    assert(report.issues.some(({ code }) => code === 'server-only-unsupported'));
});
