import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Checkpoint, qualifyDeletion } from './s3-deletion-probe';

async function ensureDirectory(path: string) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const info = await lstat(path);
    if (!info.isDirectory() || (info.mode & 0o022) !== 0 || info.uid !== process.getuid?.()) {
        throw new Error('Expected an operator-owned output directory without shared write access');
    }
}

async function writeAtomic(path: string, data: object) {
    const current = await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (current && (!current.isFile() || current.nlink !== 1 || current.uid !== process.getuid?.())) {
        throw new Error('Expected a private regular receipt');
    }
    // Create a new inode in the same directory. Never open or truncate an
    // existing receipt or follow a link to an unrelated file.
    const temp = path + '.' + randomUUID() + '.tmp';
    const file = await open(temp, 'wx', 0o600);
    try {
        try {
            await file.writeFile(JSON.stringify(data, null, 2) + '\n');
            await file.sync();
        } finally {
            await file.close();
        }
        await rename(temp, path);
    } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
    }
}

type Completed = Awaited<ReturnType<typeof qualifyDeletion>> & { endpoint: string };

export async function withDeletionReceipts(
    root: string,
    run: (checkpoint: Checkpoint) => Promise<Completed>,
) {
    const output = join(root, 'output');
    const base = join(output, 'hosted-billing');
    await ensureDirectory(output);
    await ensureDirectory(base);
    const lock = join(base, '.s3-deletion.lock');
    await mkdir(lock, { mode: 0o700 });
    try {
        const runId = randomUUID();
        const runDir = join(base, 's3-deletion-' + runId);
        await mkdir(runDir, { mode: 0o700 });
        const receipt = join(runDir, 'receipt.json');
        const latest = join(base, 's3-deletion-protocol.json');
        const info = { runId, startedAt: new Date().toISOString() };
        const stages: Partial<Record<Parameters<Checkpoint>[0], object>> = {};
        async function save(state: object) {
            await writeAtomic(receipt, state);
            await writeAtomic(latest, state);
        }
        const initial = { ...info, state: 'incomplete', success: false, productionErasureQualified: false };
        // Invalidate the convenience summary before loading credentials or
        // attempting network work. The unique receipt is the source of truth.
        await save(initial);
        const result = await run(async (mode, phase, fixture) => {
            stages[mode] = { phase, ...fixture };
            await save({ ...initial, ...stages });
        });
        const complete = { ...info, state: 'finished', ...result, finishedAt: new Date().toISOString() };
        await save(complete);
        return complete;
    } finally {
        await rmdir(lock);
    }
}
