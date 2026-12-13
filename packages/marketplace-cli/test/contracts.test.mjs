import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const cli = resolve(import.meta.dirname, '..');
const checkout = resolve(cli, '../../../or3-marketplace');

test('CLI validators run without an app, Marketplace checkout, or node_modules', async t => {
    const isolated = await mkdtemp(join(tmpdir(), 'or3-contracts-'));
    t.after(() => rm(isolated, { recursive: true, force: true }));
    const module = join(isolated, 'contracts.mjs');
    await copyFile(join(cli, 'src/contracts.mjs'), module);
    const contracts = await import(pathToFileURL(module).href);
    assert.equal(contracts.isPluginId('author.example'), true);
    assert.equal(contracts.isSemverVersion('v1.2.3'), false);
    assert.equal(contracts.parseManifestV2({}).ok, false);
    assert.deepEqual(contracts.scanCredentialText('token = "registry-auth"', 'bunfig.toml'), ['secret-registry-auth']);
    assert.deepEqual(contracts.scanCredentialText('token = "$NPM_TOKEN"', 'bunfig.toml'), []);
    assert.equal(contracts.selectionProblems({ source: { entries: [], digest: 'sha256-test' } }).length, 1);
    for (const name of ['selectFiles', 'parseDraftListingMetadata', 'parseListingMetadata', 'checkGitHubPackage']) {
        assert.equal(typeof contracts[name], 'function', name);
    }
    for (const name of ['CATALOG_TAGS', 'CATALOG_CATEGORIES', 'CATALOG_LIMITS']) {
        assert(Object.keys(contracts[name]).length > 0, name);
    }
});

test('CLI snapshot matches the neighboring Marketplace contracts', {
    skip: !existsSync(join(checkout, 'shared/validation/submission-files.ts')) || Bun.version !== '1.3.14',
}, () => {
    execFileSync('bun', ['scripts/sync-contracts.mjs', '--check'], { cwd: cli, stdio: 'pipe' });
});
