import { promises as fs } from 'node:fs';

async function stamp(path: string): Promise<string> {
    try {
        const info = await fs.stat(path, { bigint: true });
        return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
        throw error;
    }
}

/** Cache one read-only view of atomically replaced files, shared across callers.
 * Directory stamps observe renames from other processes. A short expiry also
 * rechecks out-of-band, in-place edits and damage to the underlying files. */
export function fileSnapshot<T>(maxAgeMs: number) {
    let current: { key: string; expires: number; result: Promise<T> } | undefined;
    return async (paths: readonly string[], load: () => Promise<T>): Promise<T> => {
        const key = JSON.stringify([paths, await Promise.all(paths.map(stamp))]);
        if (current?.key === key && current.expires > performance.now()) return current.result;
        const entry = { key, expires: Number.POSITIVE_INFINITY, result: Promise.resolve().then(load) };
        current = entry;
        try {
            const value = await entry.result;
            entry.expires = performance.now() + maxAgeMs;
            return value;
        } catch (error) {
            if (current === entry) current = undefined;
            throw error;
        }
    };
}
