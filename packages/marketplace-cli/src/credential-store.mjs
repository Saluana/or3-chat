import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const error = (code, message) => Object.assign(new Error(message), { code });
const systemError = () => error('credential-store-unavailable',
    'Unlock the system credential store or explicitly choose --credential-store file for a private local file.');
const privateError = () => error('credential-store-unsafe',
    'Use a private, user-owned or3-marketplace configuration directory and session file.');
const nonce = () => randomBytes(12).toString('hex');
const FILE_PREFERENCE = JSON.stringify({ store: 'file' });

// Linux containers frequently recycle PIDs. Compare the kernel's process
// birth key as well as kill(pid, 0), including across container reboots.
async function processBirth(pid) {
    if (process.platform !== 'linux') return '';
    try {
        const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
        const boot = await readFile('/proc/sys/kernel/random/boot_id', 'utf8');
        // Field 2 (comm) is parenthesized and may itself contain ')' or spaces.
        const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
        if (/^\d+$/.test(started) && boot.trim()) {
            return createHash('sha256').update(boot.trim() + ':' + started).digest('hex');
        }
    } catch { /* No /proc in some containers. Fall back to liveness. */ }
    return '';
}
const startedAt = Date.now() - process.uptime() * 1000;
let ownBirth;
const activeOwners = new Set();

function assertPrivate(info) {
    if (process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid())) throw privateError();
}

// Remove only the specific marker left by a dead owner. A delayed contender
// cannot unlink a replacement lock or expire a slow refresh in progress.
async function recoverAbandoned(lock) {
    try {
        const info = await lstat(lock);
        if (!info.isDirectory()) throw privateError();
        assertPrivate(info);
        const owners = await readdir(lock);
        if (owners.length === 0) {
            if (Date.now() - info.mtimeMs > 60_000) await rmdir(lock);
            return;
        }
        if (owners.length !== 1 || !/^[1-9]\d{0,8}-[a-f0-9]{24}$/.test(owners[0])) return;
        const pid = Number.parseInt(owners[0], 10);
        const marker = join(lock, owners[0]);
        if (activeOwners.has(marker)) return;
        try {
            process.kill(pid, 0);
            const recorded = await privateFile(marker);
            // Ignore partially written markers. On systems without /proc
            // reclaim only our own PID if the marker predates this process.
            if (/^[a-f0-9]{64}$/.test(recorded)) {
                const current = await processBirth(pid);
                if (!current || current === recorded) return;
            } else if (recorded !== '' || pid !== process.pid || (await lstat(marker)).mtimeMs >= startedAt - 5000) return;
        } catch (cause) {
            if (cause.code !== 'ESRCH') return;
        }
        await unlink(marker);
        await rmdir(lock);
    } catch (cause) {
        if (!['ENOENT', 'ENOTEMPTY'].includes(cause.code)) throw cause;
    }
}

export async function locked(lock, work, kind = 'login') {
    const until = Date.now() + 35_000;
    const owner = join(lock, process.pid + '-' + nonce());
    while (true) {
        try {
            await mkdir(lock, { mode: 0o700 });
            break;
        } catch (cause) {
            if (cause.code !== 'EEXIST') throw cause;
            if (Date.now() >= until) throw error(kind + '-busy', 'Another CLI is updating this ' + kind + '. Retry in a moment.');
            await recoverAbandoned(lock);
            await delay(75);
        }
    }
    try {
        activeOwners.add(owner);
        await writeFile(owner, await (ownBirth ??= processBirth(process.pid)), { flag: 'wx', mode: 0o600 });
        return await work();
    } finally {
        activeOwners.delete(owner);
        await rm(owner, { force: true });
        await rmdir(lock);
    }
}

async function privateFile(path) {
    try {
        const info = await lstat(path);
        if (!info.isFile() || info.nlink !== 1 || info.size > 16_384) throw privateError();
        assertPrivate(info);
        return await readFile(path, 'utf8');
    } catch (cause) {
        if (cause.code === 'ENOENT') return null;
        throw cause;
    }
}

async function writePrivate(path, value) {
    const temporary = path + '.' + nonce() + '.tmp';
    try {
        await writeFile(temporary, value, { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
    } finally {
        await rm(temporary, { force: true });
    }
}

async function systemCall(operation) {
    try {
        return await operation();
    } catch {
        // Platform-specific errors can contain credential contents.
        throw systemError();
    }
}

async function readSystem(secrets, key) {
    let timeout;
    try {
        return await Promise.race([
            systemCall(() => secrets.get(key)),
            new Promise((_, reject) => {
                timeout = setTimeout(() => reject(systemError()), 15_000);
            }),
        ]);
    } finally {
        clearTimeout(timeout);
    }
}

/** Resolve the storage mode under the same lock as refresh and replacement. */
export function credentialStore(origin, mode, secrets = globalThis.Bun?.secrets) {
    const config = process.env.XDG_CONFIG_HOME;
    if (config && !isAbsolute(config)) throw privateError();
    const directory = join(config || join(homedir(), '.config'), 'or3-marketplace');
    const hash = createHash('sha256').update(origin).digest('hex').slice(0, 16);
    const path = join(directory, 'session-' + hash + '.json');
    // Two explicitly isolated config homes must never rotate one shared
    // system credential under different locks.
    const namespace = createHash('sha256').update(directory).digest('hex').slice(0, 16);
    const key = { service: 'or3-marketplace-cli-' + namespace, name: origin };
    const requested = mode ?? process.env.OR3_MARKETPLACE_CREDENTIAL_STORE;
    if (requested && !['system', 'keychain', 'file'].includes(requested)) {
        throw error('invalid-credential-store', 'Choose --credential-store system or --credential-store file.');
    }

    return async (work) => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const info = await lstat(directory);
        if (!info.isDirectory()) throw privateError();
        assertPrivate(info);
        return locked(path + '.lock', async () => {
            const existing = await privateFile(path);
            const file = requested ? requested === 'file' : existing !== null || !!(process.env.CI && config);
            const signedOutFile = existing === FILE_PREFERENCE;
            if (!file && existing !== null && !signedOutFile) {
                throw error('credential-store-mismatch', 'Run logout --credential-store file before switching this login to the system store.');
            }
            const raw = file ? (signedOutFile ? null : existing) : await readSystem(secrets, key);
            let session = null;
            try {
                if (raw !== null) session = JSON.parse(raw);
            } catch {
                // A damaged session is signed out. Explicit login or logout
                // can replace it without asking the user to edit secrets.
            }
            return work({
                session,
                present: raw !== null,
                file,
                hidden: !file && signedOutFile && raw !== null,
                save: async (value) => {
                    if (file) return writePrivate(path, JSON.stringify(value));
                    await systemCall(() => secrets.set({ ...key, value: JSON.stringify(value) }));
                    if (signedOutFile) await rm(path, { force: true });
                },
                // Clearing a file session must not activate a different login
                // in the system store. File mode never probes that store.
                clear: () => file ? writePrivate(path, FILE_PREFERENCE) : systemCall(() => secrets.delete(key)),
            });
        });
    };
}
