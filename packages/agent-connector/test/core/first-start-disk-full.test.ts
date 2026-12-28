import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { JournalStore, LocalKeyStore } from '../../src/storage/index.ts';

// The CommonJS view can be changed. `syncBuiltinESMExports` then shows the change to `import { … } from 'node:fs'`.
const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
const posix = { skip: process.platform === 'win32' };

function directory(t: TestContext) {
    const dir = mkdtempSync(join(import.meta.dirname, '.test-'));
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        rmSync(dir, { recursive: true, force: true });
    });
    return dir;
}
const diskFull = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });

/** Replaces one `node:fs` function while `work` runs. */
function withFs<K extends 'writeFileSync' | 'fsyncSync' | 'renameSync' | 'unlinkSync' | 'rmSync'>(
    t: TestContext,
    name: K,
    replacement: (original: (typeof fs)[K]) => unknown,
    work: () => void,
) {
    const mocked = t.mock.method(fs, name, replacement(fs[name]) as never);
    syncBuiltinESMExports();
    try {
        work();
    } finally {
        mocked.mock.restore();
        syncBuiltinESMExports();
    }
}
/** The file appears, `bytes` of it fit, and then the disk is full. */
const shortWrite = (bytes: number, matches: (path: unknown) => boolean) => (original: typeof fs.writeFileSync) =>
    (path: number | string, data: Uint8Array | string, options?: object) => {
        if (!matches(path)) return original(path, data, options);
        original(path, Buffer.from(data as string).subarray(0, bytes), options);
        throw diskFull();
    };
const isDescriptor = (path: unknown) => typeof path === 'number';
const isFence = (path: unknown) => String(path).includes('authority.fence');

/** SQLite rolls back by itself when COMMIT runs out of space, so a second ROLLBACK is an error. */
function withFullCommit(t: TestContext, work: () => void) {
    const original = DatabaseSync.prototype.exec;
    let failed = 0;
    const mocked = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
        if (sql !== 'COMMIT') return original.call(this, sql);
        original.call(this, 'ROLLBACK');
        failed++;
        throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
    });
    try {
        work();
    } finally {
        mocked.mock.restore();
    }
    assert.ok(failed > 0, 'COMMIT was reached');
}
const fenceFiles = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('authority.fence'));
function opens(dir: string) {
    const store = new JournalStore(dir);
    try {
        assert.deepEqual(fenceFiles(dir), ['authority.fence']);
        return store.getHostState().hostId;
    } finally {
        store.close();
    }
}

for (const bytes of [0, 10])
    test(`a key write that stops after ${bytes} bytes leaves nothing behind`, (t) => {
        const dir = directory(t);
        const path = join(dir, 'owner.key');
        withFs(t, 'writeFileSync', shortWrite(bytes, isDescriptor), () => {
            assert.throws(() => new LocalKeyStore(dir).getKey(), /key_unavailable/);
            assert.equal(existsSync(path), false);
            // Still full on the next start.
            assert.throws(() => new LocalKeyStore(dir).getKey(), /key_unavailable/);
        });
        const key = new LocalKeyStore(dir).getKey();
        assert.equal(key.length, 32);
        assert.equal(statSync(path).size, 32);
        assert.deepEqual(new LocalKeyStore(dir).getKey(), key);
        opens(dir);
    });

test('a complete key stays when only its fsync fails', (t) => {
    const dir = directory(t);
    const path = join(dir, 'owner.key');
    withFs(
        t,
        'fsyncSync',
        () => () => {
            throw diskFull();
        },
        () => assert.throws(() => new LocalKeyStore(dir).getKey(), /key_unavailable/),
    );
    const written = readFileSync(path);
    assert.equal(written.length, 32);
    assert.deepEqual(new LocalKeyStore(dir).getKey(), written);
});

test('a key cleanup that fails does not hide the failed write', (t) => {
    const dir = directory(t);
    withFs(
        t,
        'unlinkSync',
        () => () => {
            throw new Error('cleanup failed');
        },
        () =>
            withFs(t, 'writeFileSync', shortWrite(10, isDescriptor), () =>
                assert.throws(() => new LocalKeyStore(dir).getKey(), /key_unavailable/),
            ),
    );
});

test('an incomplete key this start did not create is refused and kept', (t) => {
    const dir = directory(t);
    const path = join(dir, 'owner.key');
    fs.writeFileSync(path, Buffer.alloc(10), { mode: 0o600 });
    assert.throws(() => new LocalKeyStore(dir).getKey(), /unsafe_key/);
    assert.equal(statSync(path).size, 10);
});

test('first start recovers after COMMIT runs out of space, also twice in a row', (t) => {
    const dir = directory(t);
    withFullCommit(t, () => {
        for (let attempt = 0; attempt < 2; attempt++) {
            assert.throws(() => new JournalStore(dir), /database or disk is full/);
            assert.deepEqual(fenceFiles(dir), []);
        }
    });
    const hostId = opens(dir);
    assert.equal(opens(dir), hostId);
});

test('another first start cannot replace the fence between the identity check and cleanup', (t) => {
    const dir = directory(t);
    let writerBlocked = false;
    withFs(t, 'rmSync', (remove) => (path: string, options: import('node:fs').RmOptions) => {
        if (path === join(dir, 'authority.fence')) {
            const other = new DatabaseSync(join(dir, 'journal.sqlite'));
            try {
                other.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
            } catch (error) {
                writerBlocked = (error as { errcode?: number }).errcode === 5;
            } finally {
                other.close();
            }
        }
        remove(path, options);
    }, () => withFullCommit(t, () => assert.throws(() => new JournalStore(dir), /database or disk is full/)));
    assert.ok(writerBlocked);
    assert.deepEqual(fenceFiles(dir), []);
    opens(dir);
});

test('first start recovers after different steps fail in turn', (t) => {
    const dir = directory(t);
    withFs(t, 'writeFileSync', shortWrite(0, isDescriptor), () =>
        assert.throws(() => new JournalStore(dir), /key_unavailable/),
    );
    withFs(t, 'writeFileSync', shortWrite(5, isFence), () => assert.throws(() => new JournalStore(dir), /ENOSPC/));
    assert.deepEqual(fenceFiles(dir), []);
    withFullCommit(t, () => assert.throws(() => new JournalStore(dir), /database or disk is full/));
    opens(dir);
});

test('first start recovers when the fence is in place but its folder cannot be synced', posix, (t) => {
    const dir = directory(t);
    withFs(
        t,
        'fsyncSync',
        (original) => (fd: number) => {
            if (fs.fstatSync(fd).isDirectory()) throw diskFull();
            original(fd);
        },
        () => assert.throws(() => new JournalStore(dir), /ENOSPC/),
    );
    assert.deepEqual(fenceFiles(dir), []);
    opens(dir);
});

test('a fence whose database is gone is still refused', (t) => {
    const dir = directory(t);
    opens(dir);
    const path = join(dir, 'authority.fence');
    const fence = readFileSync(path);
    for (const suffix of ['', '-wal', '-shm']) rmSync(join(dir, 'journal.sqlite' + suffix), { force: true });
    // The second time the database exists again, without an identity.
    for (let attempt = 0; attempt < 2; attempt++) {
        assert.throws(() => new JournalStore(dir), /missing_host_identity/);
        assert.deepEqual(readFileSync(path), fence);
    }
});

test('a fence with a wiped identity is still refused', (t) => {
    const dir = directory(t);
    opens(dir);
    const fence = readFileSync(join(dir, 'authority.fence'));
    const db = new DatabaseSync(join(dir, 'journal.sqlite'));
    db.exec('DELETE FROM host_meta');
    db.close();
    assert.throws(() => new JournalStore(dir), /missing_host_identity/);
    assert.deepEqual(readFileSync(join(dir, 'authority.fence')), fence);
});

test('a failed fence update keeps the old fence and removes its own copy', (t) => {
    const dir = directory(t);
    const store = new JournalStore(dir);
    t.after(() => store.close());
    const fence = readFileSync(join(dir, 'authority.fence'));
    const before = store.getHostState();
    const failsCleanly = () => {
        assert.throws(() => store.stopAllRemoteAccess(), /ENOSPC/);
        assert.deepEqual(readFileSync(join(dir, 'authority.fence')), fence);
        assert.deepEqual(store.getHostState(), before);
    };
    withFs(t, 'writeFileSync', shortWrite(5, isFence), failsCleanly);
    assert.deepEqual(fenceFiles(dir), ['authority.fence']);
    withFs(
        t,
        'renameSync',
        () => () => {
            throw diskFull();
        },
        failsCleanly,
    );
    assert.deepEqual(fenceFiles(dir), ['authority.fence']);
    // Even a cleanup that fails reports the disk.
    withFs(
        t,
        'rmSync',
        () => () => {
            throw new Error('cleanup failed');
        },
        () => withFs(t, 'writeFileSync', shortWrite(5, isFence), failsCleanly),
    );
    assert.equal(store.stopAllRemoteAccess().remoteGeneration, before.remoteGeneration + 1);
});

test('first start recovers from real file size limits', posix, (t) => {
    const root = directory(t);
    const module = JSON.stringify(new URL('../../src/storage/index.ts', import.meta.url).href);
    const script = `const { JournalStore } = await import(${module});
        try { new JournalStore(process.argv[1]).close(); console.log('opened'); }
        catch (error) { console.log(error.message); }`;
    // The kernel enforces this limit (in KiB), so these writes fail for real: EFBIG instead of ENOSPC.
    const start = (dir: string, limit: number | 'unlimited') =>
        spawnSync(
            'bash',
            [
                '-c',
                'ulimit -f "$1" && shift && exec "$@"',
                'bash',
                String(limit),
                process.execPath,
                '--no-warnings',
                '--experimental-strip-types',
                '--input-type=module',
                '-e',
                script,
                dir,
            ],
            { encoding: 'utf8' },
        ).stdout.trim();

    // Limits below `enough` fail and ones above it work. The last failing one stops COMMIT, after the fence exists.
    const failures = new Set<string>();
    const tryLimit = (limit: number) => {
        const dir = join(root, String(limit));
        const first = start(dir, limit);
        if (first === 'opened') return true;
        failures.add(first);
        const wedged = /cannot rollback|missing_host_identity|unsafe_key/;
        assert.doesNotMatch(first, wedged, `limit ${limit}`);
        assert.deepEqual(fenceFiles(dir), [], `limit ${limit}`);
        // Tables saved by the first start can leave enough room for the second.
        assert.doesNotMatch(start(dir, limit), wedged, `second start at limit ${limit}`);
        assert.equal(start(dir, 'unlimited'), 'opened', `limit ${limit}, then space`);
        return false;
    };
    assert.equal(tryLimit(0), false);
    let low = 0;
    let enough = 4096;
    assert.equal(tryLimit(enough), true);
    while (enough - low > 1) {
        const middle = (low + enough) >> 1;
        if (tryLimit(middle)) enough = middle;
        else low = middle;
    }
    t.diagnostic([...failures].join('; '));
    assert.ok(failures.has('key_unavailable') && failures.size > 1, [...failures].join('; '));
});
