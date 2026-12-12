import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import type { z } from 'zod';
import { fileSnapshot } from '../utils/file-snapshot';
import { resolveAdminDataDir } from '../admin/auth/data-paths';

export type ShopStoreErrorCode = 'offer-invalid' | 'listing-invalid' | 'kept-invalid' | 'library-invalid' | 'storefront-invalid' | 'categories-invalid' | 'offer-conflict';

export class ShopStoreError extends Error {
    constructor(readonly code: ShopStoreErrorCode, message: string) {
        super(message);
        this.name = 'ShopStoreError';
    }
}

/** Shop records live in the admin data directory, which managed backups already cover. */
export const shopPath = (...parts: string[]) => join(resolveAdminDataDir(), 'shop', ...parts);

// One stamp-checked result per entry, bounded even if callers request arbitrary IDs.
export function shopFileCache<T>(limit: number) {
    const entries = new Map<string, ReturnType<typeof fileSnapshot<T>>>();
    return (paths: string[], load: () => Promise<T>) => {
        const key = paths[0]!;
        let read = entries.get(key);
        if (!read) {
            if (entries.size >= limit) entries.delete(entries.keys().next().value!);
            read = fileSnapshot<T>(30_000);
            entries.set(key, read);
        }
        return read(paths, load);
    };
}

/** Keep cold directory scans in filename order and bound open files and temporary buffers. */
export async function mapShopFiles<T, R>(entries: readonly T[], read: (entry: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    for (let start = 0; start < entries.length; start += 16) {
        results.push(...await Promise.all(entries.slice(start, start + 16).map(read)));
    }
    return results;
}

/** Null when the file does not exist. A damaged file is kept and reported, never replaced. */
export async function readShopFile<T>(
    path: string,
    schema: z.ZodType<T>,
    invalid: ShopStoreErrorCode
): Promise<T | null> {
    let content: string;
    try {
        content = await fs.readFile(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new ShopStoreError(invalid, `${path} cannot be read`);
    }
    try {
        return schema.parse(JSON.parse(content));
    } catch {
        throw new ShopStoreError(invalid, `${path} is damaged. Repair or restore it`);
    }
}

/** Owner-only and atomic: readers see the old file or the complete new one. */
export function writeShopFile(path: string, value: unknown): Promise<void> {
    return writeShopBytes(path, `${JSON.stringify(value)}\n`);
}

export async function writeShopBytes(path: string, bytes: string | Uint8Array): Promise<void> {
    const directory = dirname(path);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    try {
        const file = await fs.open(temporary, 'wx', 0o600);
        try {
            await file.writeFile(bytes);
            await file.sync();
        } finally {
            await file.close();
        }
        await fs.rename(temporary, path);
    } finally {
        await fs.rm(temporary, { force: true });
    }
    const handle = await fs.open(directory, constants.O_RDONLY);
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

const runtimeRequire = createRequire(import.meta.url);
type LockDatabase = Pick<import('node:sqlite').DatabaseSync, 'exec' | 'close'>;

/** The local runtime supplies SQLite even when the configured sync provider is remote. */
function openLockFile(path: string): LockDatabase {
    if (process.versions.bun) {
        const { Database } = runtimeRequire('bun:sqlite') as {
            Database: new (path: string, options: { create: true }) => LockDatabase;
        };
        return new Database(path, { create: true });
    }
    const { DatabaseSync } = runtimeRequire('node:sqlite') as typeof import('node:sqlite');
    return new DatabaseSync(path);
}

/** An empty SQLite file is a process-scoped writer lock. The OS releases it on exit.
 * Keep the inode across writes so live waiters and writers always contend on the same file.
 * Copying it into a backup copies no lock ownership.
 */
export async function withShopLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const directory = shopPath('locks');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const db = openLockFile(join(directory, `${id}.sqlite`));
    try {
        db.exec('PRAGMA busy_timeout=0');
        const deadline = Date.now() + 10_000;
        for (;;) {
            try {
                db.exec('BEGIN IMMEDIATE');
                break;
            } catch (error) {
                const { errcode, code } = error as { errcode?: number; code?: string };
                if (errcode !== 5 && code !== 'SQLITE_BUSY') throw error;
                if (Date.now() >= deadline) throw new Error('Timed out waiting for the Shop writer', { cause: error });
                await delay(25);
            }
        }
        return await work();
    } finally {
        db.close();
    }
}
