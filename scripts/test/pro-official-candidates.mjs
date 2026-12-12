// Run from Chat with Bun 1.3.14 and Node 24.22.1.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectProject, prepareCandidate } from '../../packages/marketplace-cli/src/prepare.mjs';
import {
    createV2Candidate, hashSdkArtifact, verifyCandidateDirectory,
} from '../../packages/plugin-sdk/src/candidate.ts';
import { readFileZipEntries } from '../../packages/plugin-sdk/src/cli/archive.ts';
import { buildV2Package } from '../../packages/plugin-sdk/src/cli/build.ts';
import { verifyPluginV2Compatibility } from '../../shared/plugins/v2-compatibility.ts';

// Resolve Chat's Nuxt aliases using the repository's Node/tsx configuration.
const host = JSON.parse(execFileSync('node', ['--import', 'tsx', '--input-type=module', '-e', `
    import { OR3_PLUGIN_V2_HOST_CAPABILITIES } from './server/admin/plugins/v2-host-capabilities.ts';
    console.log(JSON.stringify(OR3_PLUGIN_V2_HOST_CAPABILITIES));
`], { env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.eslint.json' }, encoding: 'utf8' }));

const development = process.argv.includes('--development');
assert.equal(Bun.version, '1.3.14');
const sdk = hashSdkArtifact('packages/plugin-sdk');
assert.deepEqual(hashSdkArtifact('node_modules/@or3/plugin-sdk'), sdk);
const scratch = mkdtempSync(join(tmpdir(), 'or3-official-'));

async function extract(zip, dir) {
    for (const { path, bytes } of await readFileZipEntries(await Bun.file(zip).bytes())) {
        assert.ok(resolve(dir, path).startsWith(dir + '/'));
        await Bun.write(join(dir, path), bytes);
    }
}

async function check(name) {
    const root = resolve('official-plugins', name);
    const report = await inspectProject(root);
    console.log(name, 'Marketplace check', report.status, report.issues.map(issue => issue.code));
    if (!development) assert.deepEqual(report.issues, []);
    else assert.deepEqual(report.issues.filter(issue =>
        !['source-dirty', 'lockfile-missing'].includes(issue.code)), []);
    const outputDirectory = join(scratch, name);
    const { packagePath, sourcePath } = await createV2Candidate(root, {
        development, outputDirectory,
        command: 'bun --no-install scripts/test/pro-official-candidates.mjs' + (development ? ' --development' : ''),
    });
    const { receipt } = await verifyCandidateDirectory(outputDirectory);
    assert.equal(receipt.source.dirty, development);
    assert.equal(receipt.build.sdkArtifactSha256, sdk.sdkArtifactSha256);
    assert.ok(receipt.build.lockfileSha256);
    const source = join(outputDirectory, 'source');
    const packed = join(outputDirectory, 'packed');
    await extract(sourcePath, source);
    await extract(packagePath, packed);
    // An extracted source archive has no Git history and must remain blocked.
    const snapshot = await inspectProject(source);
    assert.deepEqual(snapshot.issues.map(issue => issue.code), ['source-dirty']);
    const manifest = await Bun.file(join(packed, 'or3.manifest.json')).json();
    assert.equal(manifest.license, 'GPL-3.0-or-later');
    const lock = Bun.JSONC.parse(await Bun.file(join(source, 'bun.lock')).text());
    const pkg = await Bun.file(join(source, 'package.json')).json();
    assert.equal(lock.workspaces[''].name, pkg.name);
    assert.deepEqual(lock.packages, {}, 'Review any new dependencies before running offline');
    assert.equal(pkg.license, manifest.license);
    const result = verifyPluginV2Compatibility({ manifest, host, dependencies: [] });
    assert.equal(result.status, 'compatible', JSON.stringify(result));
    const run = (cwd, ...args) => execFileSync(process.execPath, args, { cwd, stdio: 'inherit' });
    run(source, 'install', '--frozen-lockfile', '--ignore-scripts', '--registry', process.env.BUN_CONFIG_REGISTRY);
    run(source, '--no-install', '.authoring/generate.mjs', '--check');
    const build = await buildV2Package(source);
    assert.equal(build.pack.verification.digest, receipt.packageTreeSha256);
    // Run the source archive's suite against the actual bundled client.
    cpSync(join(source, 'client.test.mjs'), join(packed, 'client.test.mjs'));
    run(packed, 'test', '--max-concurrency=1', './client.test.mjs');
    if (!development) await prepareCandidate({ root, report, candidateDirectory: outputDirectory });
    console.log(JSON.stringify({ receipt, grants: manifest.requestedGrants }));
}

try {
    // Supply the same SDK to extracted sources and the CLI's frozen rebuild.
    // No registry access, lifecycle scripts, shared cache or vendored binaries.
    process.env.TMPDIR = scratch;
    assert.equal(tmpdir(), scratch);
    process.env.BUN_INSTALL_CACHE_DIR = join(scratch, 'cache');
    process.env.BUN_CONFIG_REGISTRY = 'http://127.0.0.1:1';
    const peer = join(scratch, 'node_modules/@or3/plugin-sdk');
    for (const part of ['package.json', 'src']) {
        cpSync(join('packages/plugin-sdk', part), join(peer, part), { recursive: true });
    }
    assert.deepEqual(hashSdkArtifact(peer), sdk);
    console.log(new Date().toISOString(), 'Chat', (await Bun.file('package.json').json()).version,
        'host', host.or3Version, 'API', host.pluginApiVersion);
    for (const name of ['or3-document-utilities', 'or3-model-compare', 'or3-prompt-workbench']) {
        await check(name);
    }
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
