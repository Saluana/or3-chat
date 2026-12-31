// Invoked only by the Mac shell. The Keychain key arrives once via stdin.
// The server must be stopped for all operations except commit.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
    closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
    realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { derive } from './local-server-identity.mjs';

function check(valid) {
    if (!valid) throw Error('Invalid local backup or installation');
}

const info = path => lstatSync(path, { throwIfNoEntry: false });
const regular = stat => stat?.isFile() && stat.nlink === 1;
const owned = stat => stat?.uid === process.getuid() && !(stat.mode & 0o077);
function privateDirectory(path) {
    const stat = info(path);
    check(owned(stat) && stat.isDirectory());
}

function read(fd, length) {
    const data = Buffer.alloc(length);
    for (let offset = 0; offset < length;) {
        const bytes = readSync(fd, data, offset, length - offset);
        check(bytes);
        offset += bytes;
    }
    return data;
}

function withFile(path, write, run) {
    if (!write) check(regular(info(path)));
    const fd = openSync(path, constants.O_NOFOLLOW | (write
        ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
        : constants.O_RDONLY), 0o600);
    try {
        const stat = fstatSync(fd);
        check(regular(stat));
        const result = run(fd, stat);
        if (write) fsyncSync(fd);
        return result;
    } finally {
        closeSync(fd);
    }
}

// Match the launcher's authenticated installation identity. A backup cannot
// initialize a new server or silently substitute a different installation.
function installation(directory, key) {
    const port = installationPort(directory, key);
    for (const name of ['storage', 'admin', 'extensions']) privateDirectory(join(directory, name));
    for (const name of ['auth.sqlite', 'secrets.sqlite', 'sync.sqlite']) {
        withFile(join(directory, name), false, (fd, stat) => {
            check(owned(stat) && stat.size >= 512 && read(fd, 16).toString() === 'SQLite format 3\0');
        });
    }
    return port;
}

// Restoring can repair missing or damaged data. Only the authenticated
// manifest identifies the original folder, including during rollback.
function installationPort(directory, key) {
    privateDirectory(directory);
    const state = withFile(join(directory, 'server.json'), false, (fd, stat) => {
        check(owned(stat) && stat.size < 4096);
        return JSON.parse(read(fd, stat.size).toString());
    });
    const { port } = state;
    const mac = createHmac('sha256', derive(key, 'manifest')).update(JSON.stringify([1, port, true])).digest('hex');
    check(state.version === 1 && state.initialized === true && state.mac === mac &&
        Number.isInteger(port) && port > 1023 && port <= 65535);
    return port;
}

// Hold the launcher's exclusive port until the copy or directory swap finishes.
async function stopped(port, run) {
    const reservation = createServer(socket => socket.destroy());
    reservation.listen(port, '127.0.0.1');
    await once(reservation, 'listening');
    try {
        run();
    } finally {
        reservation.close();
    }
}

// Version 1: magic, 32-byte salt, then numbered AES-GCM frames. Each entry
// is [relative path, size or null for directory], followed by its file chunks.
// A final authenticated null entry is required. No plaintext temporary archive.
const magic = Buffer.from('OR3BACKUP\x01');
const limit = 256 * 1024;
function frames(fd, key, write) {
    const salt = write ? randomBytes(32) : read(fd, magic.length + 32);
    if (write) writeFileSync(fd, Buffer.concat([magic, salt]));
    else check(salt.subarray(0, magic.length).equals(magic));
    const secret = hkdfSync('sha256', Buffer.from(key, 'hex'), salt.subarray(-32), 'or3:mac-server:v1:backup', 32);
    let count = 0;
    return bytes => {
        const nonce = Buffer.alloc(12);
        nonce.writeUInt32BE(count++, 8);
        if (write) {
            check(bytes.length > 0 && bytes.length <= limit);
            const cipher = createCipheriv('aes-256-gcm', secret, nonce);
            const length = Buffer.alloc(4);
            length.writeUInt32BE(bytes.length);
            writeFileSync(fd, Buffer.concat([length, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]));
            return;
        }
        const size = read(fd, 4).readUInt32BE();
        check(size > 0 && size <= limit);
        const decipher = createDecipheriv('aes-256-gcm', secret, nonce);
        const data = read(fd, size);
        decipher.setAuthTag(read(fd, 16));
        return Buffer.concat([decipher.update(data), decipher.final()]);
    };
}

function safePath(root, name) {
    check(typeof name === 'string' && name.length <= 4096 && !/[\\:\0]/.test(name));
    const parts = name.split('/');
    check(parts.length <= 128 && parts.every(part => part && part !== '.' && part !== '..'));
    return join(root, name);
}

function archive(directory, key, path) {
    withFile(path, true, fd => {
        try {
            const frame = frames(fd, key, true);
            const entry = value => frame(Buffer.from(JSON.stringify(value)));
            function visit(folder) {
                for (const child of readdirSync(join(directory, folder))) {
                    const name = folder ? folder + '/' + child : child;
                    const source = safePath(directory, name);
                    const stat = info(source);
                    check(stat?.uid === process.getuid());
                    if (stat.isDirectory()) {
                        entry([name, null]);
                        visit(name);
                    } else {
                        withFile(source, false, (input, before) => {
                            entry([name, before.size]);
                            for (let left = before.size; left > 0; left -= limit) frame(read(input, Math.min(left, limit)));
                            const after = fstatSync(input);
                            check(before.size === after.size && before.ctimeMs === after.ctimeMs);
                        });
                    }
                }
            }
            visit('');
            entry(null);
        } catch (error) {
            if (info(path)?.ino === fstatSync(fd).ino) unlinkSync(path);
            throw error;
        }
    });
}

function extract(directory, key, path) {
    withFile(path, false, fd => {
        const frame = frames(fd, key, false);
        while (true) {
            const entry = JSON.parse(frame().toString());
            if (entry === null) break;
            check(Array.isArray(entry) && entry.length === 2);
            const [name, size] = entry;
            const output = safePath(directory, name);
            if (size === null) mkdirSync(output, { mode: 0o700 });
            else {
                check(Number.isSafeInteger(size) && size >= 0);
                withFile(output, true, file => {
                    for (let left = size; left > 0; left -= limit) {
                        const bytes = frame();
                        check(bytes.length === Math.min(limit, left));
                        writeFileSync(file, bytes);
                    }
                });
            }
        }
        check(readSync(fd, Buffer.alloc(1)) === 0);
    });
}

async function execute({ directory, key, action, path }) {
    check(typeof key === 'string' && /^[0-9a-f]{64}$/.test(key));
    check(isAbsolute(directory) && resolve(directory) === directory && basename(directory));
    const pending = directory + '.restore-pending';
    const previous = join(pending, 'previous');
    const staged = join(pending, 'staged');
    const finish = kind => renameSync(pending, directory + '.' + kind + '-' + Date.now() + '-' + randomBytes(8).toString('hex'));

    // The presence and location of the original folder are the journal. Each
    // rename is on one volume and rollback can itself be interrupted and retried.
    if (action === 'commit' || action === 'rollback') {
        if (!info(pending) && action === 'rollback') return;
        privateDirectory(pending);
        if (action === 'commit') {
            const port = installation(directory, key);
            check(installationPort(previous, key) === port);
            check(!info(staged) && !info(join(pending, 'failed')));
            // A crash before the rename rolls this marker back with the new
            // folder. After the rename the shell must clear WebKit before use.
            writeFileSync(join(directory, '.reset-workspace'), 'https://127.0.0.1:' + port,
                { mode: 0o600, flag: 'wx', flush: true });
            return finish('before-restore');
        }
        const original = info(previous) ? previous : directory;
        return stopped(installationPort(original, key), () => {
            if (info(previous)) {
                if (info(directory)) {
                    privateDirectory(directory);
                    const failed = join(pending, 'failed');
                    check(!info(failed));
                    renameSync(directory, failed);
                }
                renameSync(previous, directory);
            }
            finish('cancelled-restore');
        });
    }

    check(action === 'restore' || action === 'backup');
    check(!info(pending) && isAbsolute(path) && resolve(path) === path && path.endsWith('.or3backup'));
    const root = realpathSync(directory);
    const parent = realpathSync(dirname(path));
    check(parent !== root && !parent.startsWith(root + sep));
    const port = action === 'backup' ? installation(directory, key) : installationPort(directory, key);
    check(!info(join(directory, '.reset-workspace')));
    return stopped(port, () => {
        if (action === 'backup') return archive(directory, key, path);
        mkdirSync(pending, { mode: 0o700 });
        try {
            mkdirSync(staged, { mode: 0o700 });
            extract(staged, key, path);
            check(installation(staged, key) === port && !info(join(staged, '.reset-workspace')));
            renameSync(directory, previous);
            try {
                renameSync(staged, directory);
            } catch (error) {
                renameSync(previous, directory);
                throw error;
            }
        } catch (error) {
            // Only clean the staging area if the original remains in place.
            if (!info(previous) && info(directory)) rmSync(pending, { recursive: true });
            throw error;
        }
    });
}

process.umask(0o077);
try {
    process.stdin.setEncoding('utf8');
    let line = '';
    for await (const chunk of process.stdin) {
        line += chunk;
        check(line.length <= 16_384);
        if (line.includes('\n')) break;
    }
    check(line.endsWith('\n'));
    await execute(JSON.parse(line));
} catch {
    // Native displays a localized failure. Never forward credentials, paths or
    // decrypted content from parsing errors to the terminal.
    process.exitCode = 1;
}
