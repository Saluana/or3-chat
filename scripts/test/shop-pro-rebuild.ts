import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const execute = promisify(execFile);

/** Called only after the disposable SQLite host exits, including all database writers. */
export async function restoreProSnapshot(root: string, origin: string, keys: string) {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.match(basename(root), /^or3-workspace-cloud-e2e-[a-zA-Z0-9]+$/);
    assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
    const inventory = JSON.parse(await readFile(join(root, 'inventory.json'), 'utf8'));
    assert.match(inventory.siteId, /^site_[a-f0-9]{32}$/);
    assert.equal(inventory.packages.length, 2);
    const restored = join(root, 'restored');
    const cold = join(root, 'stopped');
    await mkdir(cold, { mode: 0o700 });
    await mkdir(restored, { mode: 0o700 });
    // Move original state out of reach so a compiled-in old path cannot pass the drill.
    const files = (await readdir(root)).filter(name =>
        /^(?:admin|extensions|storage|(?:auth|sync|billing)\.sqlite(?:-wal|-shm|-journal)?)$/.test(name));
    for (const required of ['admin', 'extensions', 'auth.sqlite', 'sync.sqlite']) assert(files.includes(required));
    for (const name of files) {
        await rename(join(root, name), join(cold, name));
        await cp(join(cold, name), join(restored, name), { recursive: true });
    }
    const extensions = join(restored, 'extensions');
    const results = [];
    for (const [index, item] of inventory.packages.entries()) {
        assert.match(item.acquisitionId, /^pa_[a-f0-9]{32}$/);
        const directory = join(root, 'exports', item.acquisitionId);
        const verify = async (path: string) => {
            const { stdout } = await execute('node', ['--import', 'tsx', 'scripts/cli/verify-pro-backup.ts',
                path, join(root, 'receipt-keys.json'), inventory.siteId, item.acquisitionId, item.releaseId,
                ...(index === 0 ? [extensions] : [])], { env: {
                    ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.eslint.json', OR3_EXTENSIONS_ROOT: extensions,
                    OR3_MARKETPLACE_REGISTRY_ORIGIN: origin, OR3_MARKETPLACE_RELEASE_KEYS: keys,
                } });
            return JSON.parse(stdout);
        };
        const result = await verify(directory);
        assert.equal(result.installedChecked, index === 0);
        assert.equal(result.releaseId, item.releaseId);
        assert.equal(result.packageTreeSha256, item.packageTreeSha256);
        for (const file of ['package.zip', 'evidence.json']) {
            assert((await readFile(join(directory, file))).equals(
                await readFile(join(extensions, '.pro-evidence', item.acquisitionId, file))));
        }
        results.push(result);
        if (index === 0) {
            const mixed = join(root, 'mixed-export');
            const other = inventory.packages[1].acquisitionId;
            assert.match(other, /^pa_[a-f0-9]{32}$/);
            await mkdir(mixed, { mode: 0o700 });
            await cp(join(directory, 'evidence.json'), join(mixed, 'evidence.json'));
            await cp(join(root, 'exports', other, 'package.zip'), join(mixed, 'package.zip'));
            await assert.rejects(verify(mixed), { code: 1, stderr: /Pro backup verification failed/ });
        }
    }
    await writeFile(join(root, 'test-results', 'verified-backups.json'),
        JSON.stringify({ results, mismatchedZipRejected: true }, null, 2));
    return restored;
}
