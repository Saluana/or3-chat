import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
    chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
    rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const command = fileURLToPath(new URL('../local-server-backup.mjs', import.meta.url));

async function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'or3-backup-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'Server');
    const path = join(root, 'saved.or3backup');
    const key = randomBytes(32).toString('hex');
    const pending = directory + '.restore-pending';
    const busy = createServer();
    busy.listen(0, '127.0.0.1');
    await once(busy, 'listening');
    const { port } = busy.address();
    busy.close();
    const signing = Buffer.from(hkdfSync('sha256', Buffer.from(key, 'hex'), '', 'or3:mac-server:v1:manifest', 32));
    const mac = createHmac('sha256', signing.toString('hex')).update(JSON.stringify([1, port, true])).digest('hex');
    mkdirSync(directory, { mode: 0o700 });
    const manifest = { version: 1, port, initialized: true, mac };
    writeFileSync(join(directory, 'server.json'), JSON.stringify(manifest), { mode: 0o600 });
    for (const name of ['admin', 'storage', 'extensions']) mkdirSync(join(directory, name), { mode: 0o700 });
    for (const name of ['auth.sqlite', 'secrets.sqlite', 'sync.sqlite']) {
        const file = join(directory, name);
        const db = new DatabaseSync(file);
        db.exec('CREATE TABLE test(value TEXT); INSERT INTO test VALUES (\'private data\')');
        db.close();
        chmodSync(file, 0o600);
    }
    const file = join(directory, 'storage', 'private-name');
    writeFileSync(file, 'private data');
    const invoke = (action, success = true, override = {}) => {
        const result = spawnSync(process.execPath, [command], {
            input: JSON.stringify({ directory, key, action, path, ...override }) + '\n',
            encoding: 'utf8', timeout: 15_000,
        });
        assert.ok(!result.stdout && !result.stderr, 'backup CLI emitted output');
        assert.equal(result.status, success ? 0 : 1, action);
    };
    return { root, directory, key, path, file, pending, invoke, busy, port };
}

test('full backup, boot failure rollback and commit retaining the original', async t => {
    const { invoke, file, root, directory, path, pending } = await fixture(t);
    const data = randomBytes(900_000);
    writeFileSync(join(directory, 'storage', 'large'), data);
    writeFileSync(join(directory, 'sync.sqlite-wal'), 'WAL contents');
    invoke('backup');
    const backup = readFileSync(path);
    for (const field of ['private data', 'private-name', 'WAL contents']) assert.equal(backup.includes(field), false);
    invoke('backup', false);
    assert.ok(backup.equals(readFileSync(path)));
    writeFileSync(file, 'newer');
    unlinkSync(join(directory, 'storage', 'large'));
    invoke('restore');
    assert.equal(readFileSync(file, 'utf8'), 'private data');
    assert.ok(data.equals(readFileSync(join(directory, 'storage', 'large'))));
    assert.equal(readFileSync(join(directory, 'sync.sqlite-wal'), 'utf8'), 'WAL contents');
    invoke('restore', false);
    invoke('backup', false, { path: join(root, 'new.or3backup') });
    unlinkSync(join(directory, 'auth.sqlite'));
    invoke('commit', false);
    invoke('rollback');
    assert.equal(readFileSync(file, 'utf8'), 'newer');
    invoke('rollback');
    invoke('restore');
    invoke('commit');
    assert.equal(existsSync(pending), false);
    const safety = readdirSync(root).find(name => name.startsWith('Server.before-restore-'));
    assert.equal(readFileSync(join(root, safety, 'previous/storage/private-name'), 'utf8'), 'newer');
    assert.equal(readFileSync(file, 'utf8'), 'private data');
});

test('tampering, truncation, trailing data and another installation leave the original alone', async t => {
    const { invoke, file, path, pending, root } = await fixture(t);
    invoke('backup');
    const valid = readFileSync(path);
    const modified = Buffer.from(valid);
    modified[modified.length - 1] ^= 1;
    writeFileSync(file, 'preserve');
    const other = await fixture(t);
    invoke('restore', false, { key: other.key });
    other.invoke('restore', false, { path });
    for (const data of [modified, valid.subarray(0, -21), Buffer.concat([valid, Buffer.alloc(1)])]) {
        writeFileSync(path, data);
        invoke('restore', false);
        assert.equal(existsSync(pending), false);
        assert.equal(readFileSync(file, 'utf8'), 'preserve');
    }
    assert.deepEqual(readdirSync(root).sort(), ['Server', 'saved.or3backup']);
});

test('disallows links, missing state, in-place destinations and live server copies', async t => {
    const { invoke, directory, path, file, busy, port, root } = await fixture(t);
    busy.listen(port, '127.0.0.1');
    await once(busy, 'listening');
    try { invoke('backup', false); }
    finally { busy.close(); }
    invoke('backup', false, { path: join(directory, 'storage', 'nested.or3backup') });
    const child = join(directory, 'extensions', 'linked');
    for (const link of [symlinkSync, linkSync]) {
        link(link === linkSync ? file : root, child);
        invoke('backup', false);
        assert.equal(existsSync(path), false);
        unlinkSync(child);
    }
    invoke('backup');
    const linked = join(root, 'linked.or3backup');
    symlinkSync(path, linked);
    invoke('restore', false, { path: linked });
    unlinkSync(join(directory, 'server.json'));
    invoke('restore', false);
    invoke('backup', false, { path: join(root, 'bad.or3backup') });
});

test('restores a damaged installation without clearing workspace state until commit', async t => {
    const { directory, invoke, port, root, pending } = await fixture(t);
    const marker = join(directory, '.reset-workspace');
    const secrets = join(directory, 'secrets.sqlite');
    const auth = join(directory, 'auth.sqlite');
    invoke('backup');
    unlinkSync(secrets);
    invoke('backup', false, { path: join(root, 'incomplete.or3backup') });
    invoke('restore');
    assert.ok(existsSync(secrets));
    assert.equal(existsSync(marker), false);
    // Simulate a crash just before the final journal rename.
    writeFileSync(marker, 'https://127.0.0.1:' + port);
    invoke('rollback');
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(secrets), false);
    writeFileSync(auth, 'damaged');
    invoke('restore');
    invoke('commit');
    assert.equal(existsSync(pending), false);
    invoke('rollback');
    assert.equal(readFileSync(marker, 'utf8'), 'https://127.0.0.1:' + port);
    assert.ok(existsSync(secrets));
    assert.equal(readFileSync(auth).subarray(0, 16).toString(), 'SQLite format 3\0');
    invoke('backup', false, { path: join(root, 'stale.or3backup') });
    unlinkSync(marker);
    invoke('backup', true, { path: join(root, 'recovered.or3backup') });
});

test('rejects even authenticated traversal before creating a path outside staging', async t => {
    const { invoke, key, root, path } = await fixture(t);
    const salt = randomBytes(32);
    const secret = hkdfSync('sha256', Buffer.from(key, 'hex'), salt, 'or3:mac-server:v1:backup', 32);
    const cipher = createCipheriv('aes-256-gcm', secret, Buffer.alloc(12));
    const encrypted = cipher.update(JSON.stringify(['../../escaped', null]));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(encrypted.length);
    writeFileSync(path, Buffer.concat([Buffer.from('OR3BACKUP\x01'), salt, size, encrypted, cipher.final(), cipher.getAuthTag()]));
    invoke('restore', false);
    assert.equal(existsSync(join(root, 'escaped')), false);
});

test('rollback is restartable between either pair of directory renames', async t => {
    const { invoke, pending, file, directory } = await fixture(t);
    invoke('backup');
    writeFileSync(file, 'original');
    for (const name of ['staged', 'failed']) {
        invoke('restore');
        renameSync(directory, join(pending, name));
        invoke('rollback');
        assert.equal(existsSync(pending), false);
        assert.equal(readFileSync(file, 'utf8'), 'original');
    }
});
