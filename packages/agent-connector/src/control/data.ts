import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { prepareDirectory } from '../storage/encryption.ts';
import { schema, connectorSchema } from '../storage/schema.ts';
import { isUpgradeCopy, removeUpgradeCopies, unfinishedCopy, upgradeCopy } from '../storage/upgrade-copies.ts';

// Check before JournalStore opens the database. Its constructor applies additive migrations.
const format = createHash('sha256')
    .update(schema + connectorSchema)
    .digest('hex');
const marker = 'desktop-format';
const day = 24 * 60 * 60_000;

export function prepareData(dir: string) {
    prepareDirectory(dir);
    const db = join(dir, 'journal.sqlite');
    const lockPath = join(dir, 'foreground.lock');
    for (const file of [
        db,
        db + '-shm',
        db + '-wal',
        db + '-journal',
        lockPath,
        lockPath + '-journal',
        join(dir, marker),
    ]) {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()))
            throw Error('unsafe_data_file');
    }
    const lock = new DatabaseSync(lockPath);
    try {
        try {
            lock.exec('BEGIN EXCLUSIVE');
        } catch (error) {
            if ((error as { errcode?: number }).errcode !== 5) throw error;
            const reader = new DatabaseSync(db, { readOnly: true });
            try {
                const pid = Number(reader.prepare('SELECT pid FROM foreground WHERE id=1').get()?.pid);
                if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('already_running');
                return pid;
            } finally {
                reader.close();
            }
        }
        if (
            !existsSync(db) ||
            (existsSync(join(dir, marker)) && readFileSync(join(dir, marker), 'utf8') === format)
        )
            return;
        // The upgrade failed and is tried again. The first copy is the one worth keeping.
        const start = basename(upgradeCopy(dir)) + format.slice(0, 12);
        if (readdirSync(dirname(dir)).some((name) => name.startsWith(start) && isUpgradeCopy(dir, name) &&
            Date.now() - lstatSync(join(dirname(dir), name)).mtimeMs < day)) return;
        // Hold the journal writer lock as well. Offline CLI commands don't take the foreground lock.
        const writer = new DatabaseSync(db);
        try {
            writer.exec('BEGIN IMMEDIATE');
            const copy = mkdtempSync(unfinishedCopy(dir));
            cpSync(dir, copy, {
                recursive: true,
                verbatimSymlinks: true,
                filter: (file) => {
                    const stat = lstatSync(file);
                    return (stat.isDirectory() || stat.isFile()) && !/\/launch-[\da-f-]+\.html$/.test(file);
                },
            });
            renameSync(copy, upgradeCopy(dir) + format.slice(0, 12) + copy.slice(-7));
        } finally {
            writer.close();
        }
    } finally {
        lock.close();
    }
}

/** The data opened. Copies from earlier upgrades have done their work after a week. */
export function markFormat(dir: string) {
    removeUpgradeCopies(dir, 7 * day);
    const temp = join(dir, marker + '.' + process.pid);
    writeFileSync(temp, format, { mode: 0o600, flag: 'wx' });
    renameSync(temp, join(dir, marker));
}
