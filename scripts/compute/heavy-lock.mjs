#!/usr/bin/env node
/**
 * @module scripts/compute/heavy-lock
 *
 * Runs one heavy job (full lint, type-check, build, browser suite, image build)
 * at a time across every checkout on this machine, and only with enough free
 * disk for it to finish.
 *
 * node scripts/compute/heavy-lock.mjs [--wait-ms 300000] [--min-disk-gb 10] [--name <label>] -- <command...>
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const DEFAULT_LOCK_DIR = join(tmpdir(), 'or3-heavy-job.lock');
const DEFAULT_WAIT_MS = 5 * 60_000;
const DEFAULT_STALE_MS = 2 * 60 * 60_000;
const DEFAULT_MIN_FREE_GB = 10;
/** Time allowed between creating a lock directory and writing its owner. */
const WRITE_GRACE_MS = 10_000;
const USAGE = 'Usage: node scripts/compute/heavy-lock.mjs [--wait-ms 300000] [--min-disk-gb 10] [--name <label>] -- <command...>';

function amount(name, value) {
    const number = Number(value);
    if (String(value).trim() === '' || !Number.isFinite(number) || number < 0) {
        throw new Error(`${name} must be a number of 0 or more, not "${value}".`);
    }
    return number;
}

/**
 * Throws when the filesystem holding `path` is too full for heavy work.
 * A minimum of 0 turns the check off.
 *
 * @param {{ path?: string, minGb?: number, statfs?: (path: string) => { bavail: number, bsize: number } }} [options]
 * @returns {number} free space in GiB
 */
export function assertFreeDisk({ path = process.cwd(), minGb, statfs = statfsSync } = {}) {
    const minimum = minGb ?? amount('OR3_MIN_FREE_DISK_GB', process.env.OR3_MIN_FREE_DISK_GB || DEFAULT_MIN_FREE_GB);
    const { bavail, bsize } = statfs(path);
    const free = (bavail * bsize) / 1024 ** 3;
    if (free < minimum) {
        throw new Error(`Not enough free disk for heavy work: ${free.toFixed(1)} GiB free at ${path}, ${minimum} GiB required. ` +
            'See the reclaimable worktree caches with: node scripts/compute/worktree-hygiene.mjs --sizes ' +
            '(report only; --clean deletes them).');
    }
    return free;
}

function isProcessAlive(pid) {
    try { process.kill(pid, 0); return true; }
    catch (error) { return error.code === 'EPERM'; }
}

function readOwner(lockDir) {
    try { return JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')); }
    catch { return null; }
}

function olderThan(path, ms) {
    try { return Date.now() - statSync(path).mtimeMs > ms; }
    catch { return false; }
}

function isStale(lockDir, staleMs) {
    const owner = readOwner(lockDir);
    // No readable owner: just created, or left by a process killed mid-write.
    if (!Number.isInteger(owner?.pid)) return olderThan(lockDir, WRITE_GRACE_MS);
    return !isProcessAlive(owner.pid) || Date.now() - Date.parse(owner.startedAt) > staleMs;
}

/** Only one waiter may remove a stale lock, or a second could delete its successor's. */
function reclaim(lockDir, staleMs) {
    const guard = `${lockDir}.reclaim`;
    try { mkdirSync(guard); }
    catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (olderThan(guard, WRITE_GRACE_MS)) rmSync(guard, { recursive: true, force: true });
        return;
    }
    try { if (isStale(lockDir, staleMs)) rmSync(lockDir, { recursive: true, force: true }); }
    finally { rmSync(guard, { recursive: true, force: true }); }
}

function tryCreate(lockDir, owner) {
    try { mkdirSync(lockDir); }
    catch (error) {
        if (error.code === 'EEXIST') return false;
        throw error;
    }
    try { writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(owner)); }
    catch (error) {
        rmSync(lockDir, { recursive: true, force: true });
        throw error;
    }
    return true;
}

/**
 * Waits for the machine-wide lock. A lock whose owner has exited, or that is
 * older than `staleMs`, is taken over.
 *
 * @param {{ lockDir?: string, command?: string, cwd?: string, waitMs?: number, staleMs?: number,
 *   pollMs?: number, signal?: AbortSignal, onWait?: (owner: { pid?: number, command?: string, cwd?: string } | null) => void }} [options]
 */
export async function acquireHeavyLock({
    lockDir = DEFAULT_LOCK_DIR, command = '', cwd = process.cwd(), waitMs = DEFAULT_WAIT_MS,
    staleMs = DEFAULT_STALE_MS, pollMs = 1_000, signal, onWait,
} = {}) {
    const deadline = Date.now() + waitMs;
    let announced = false;
    for (;;) {
        signal?.throwIfAborted();
        const owner = { pid: process.pid, command, cwd, startedAt: new Date().toISOString(), token: randomUUID() };
        if (tryCreate(lockDir, owner)) {
            return {
                owner,
                // A lock taken over after `staleMs` belongs to someone else now.
                release() {
                    if (readOwner(lockDir)?.token === owner.token) rmSync(lockDir, { recursive: true, force: true });
                },
            };
        }
        if (isStale(lockDir, staleMs)) {
            reclaim(lockDir, staleMs);
            if (!existsSync(lockDir)) continue; // Take it even when not waiting.
        }
        const holder = readOwner(lockDir);
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            throw new Error(`Another heavy job still holds ${lockDir}` +
                (holder ? `: PID ${holder.pid}, ${holder.command} (in ${holder.cwd}, since ${holder.startedAt}).` : '.'));
        }
        if (holder && !announced) { onWait?.(holder); announced = true; }
        await sleep(Math.min(pollMs, remaining), undefined, { signal });
    }
}

/**
 * Runs `command` while holding the lock and resolves with its exit code.
 *
 * @param {{ command: string[], name?: string, minGb?: number, waitMs?: number, lockDir?: string }} options
 * @returns {Promise<number>}
 */
export async function runHeavyJob({ command, name, minGb, waitMs, lockDir }) {
    assertFreeDisk({ minGb });
    const waiting = new AbortController();
    let child;
    let stoppedBy;
    const forward = signal => {
        stoppedBy = signal;
        waiting.abort();
        child?.kill(signal);
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, forward);
    let lock;
    try {
        lock = await acquireHeavyLock({
            lockDir, waitMs, command: name ?? command.join(' '), signal: waiting.signal,
            onWait: holder => console.error(`[heavy-lock] Waiting for PID ${holder.pid}: ${holder.command} (in ${holder.cwd})`),
        });
        assertFreeDisk({ minGb }); // The job waited for may have filled the disk.
        child = spawn(command[0], command.slice(1), { stdio: 'inherit' });
        return await new Promise(resolve => {
            child.once('error', error => {
                console.error(`[heavy-lock] Cannot start ${command[0]}: ${error.message}`);
                resolve(127);
            });
            child.once('exit', (code, signal) => resolve(code ?? 128 + constants.signals[signal]));
        });
    } catch (error) {
        if (stoppedBy) return 128 + constants.signals[stoppedBy];
        throw error;
    } finally {
        lock?.release();
        for (const signal of signals) process.off(signal, forward);
    }
}

function parseArguments(argv) {
    const separator = argv.indexOf('--');
    const command = separator < 0 ? [] : argv.slice(separator + 1);
    if (!command.length) throw new Error(USAGE);
    const options = { command };
    for (let index = 0; index < separator; index += 2) {
        const [flag, value] = [argv[index], argv[index + 1]];
        if (index + 1 >= separator) throw new Error(USAGE);
        if (flag === '--wait-ms') options.waitMs = amount(flag, value);
        else if (flag === '--min-disk-gb') options.minGb = amount(flag, value);
        else if (flag === '--name') options.name = value;
        else throw new Error(`Unknown option ${flag}\n${USAGE}`);
    }
    return options;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try { process.exitCode = await runHeavyJob(parseArguments(process.argv.slice(2))); }
    catch (error) {
        console.error(`[heavy-lock] ${error.message}`);
        process.exitCode = 1;
    }
}
